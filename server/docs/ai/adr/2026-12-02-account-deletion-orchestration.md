# Invert Account Deletion Orchestration and Enforce Unidirectional API-to-Auth S2S Calls

- Status: Accepted
- Date: 2026-12-02
- Scope: `server/packages/internal-auth-shared`, `server/apps/auth`, `server/apps/api`, `packages/stage-pages`, `server/docker-compose.yaml`
- Follow-up to: `server/docs/ai/adr/2026-12-02-internal-s2s-auth-and-events.md`

## Problem

After PR #3662 moved internal event delivery onto Redis Streams, one reverse synchronous HTTP call remained:

1. Clients sent `POST /api/auth/delete-account` directly to Auth.
2. Auth called `POST /internal/auth/user-deletion/check` on Resource API to check renewing RevenueCat subscriptions.
3. Resource API also called `GET /internal/auth/session` on Auth for BFF cookie sessions, with no internal S2S credential.

This created a cyclic runtime dependency between Auth and Resource API:

- Auth required `RESOURCE_SERVER_URL` and knew about business subscription rules.
- `GET /internal/auth/session` relied on network isolation alone instead of zero-trust request-bound authentication.
- Public Better Auth deletion routes (`/api/auth/delete-account` and `/api/auth/delete-user`) lived on Auth, while the subscription rule lived in Resource API.

## Decision

Invert account deletion control so Resource API orchestrates the business flow and Auth acts as a pure bottom-layer identity provider. All internal HTTP calls flow strictly in one direction: `API -> Auth`.

```mermaid
flowchart LR
  Client["Stage Web / Desktop / Pocket"] -->|"POST /api/v1/account/delete\n(Bearer JWT or Cookie)"| API["server/apps/api\n(Orchestrator & Signer)"]
  API -->|"Local check"| RC["RevenueCat Subscriber Client"]
  API -->|"GET /internal/auth/session\nEd25519 JWT (no jti write)"| Auth["server/apps/auth\n(Bottom-Layer IdP & Verifier)"]
  API -->|"POST /internal/auth/delete-account\nEd25519 JWT + Redis jti replay check"| Auth
  Auth -->|"XADD user.deleted"| Redis[("Redis Streams\naccount-events")]
  Redis -->|"XREADGROUP"| API
  Redis -->|"XREADGROUP"| Cloud["AIRI Cloud"]
```

### 1. Strict Unidirectional S2S Auth (`API -> Auth`)

- Swap key roles in `@proj-airi/internal-auth-shared` consumers:
  - `server/apps/api` holds `INTERNAL_AUTH_PRIVATE_KEY` and signs outbound requests as `service:airi-api` with `aud: service:airi-auth`.
  - `server/apps/auth` holds `INTERNAL_AUTH_PUBLIC_JWKS` and verifies inbound requests on `/internal/auth/*`.
- Replace `INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK` with two least-privilege scopes:
  - `internal:auth:session:read` for `GET /internal/auth/session`
  - `internal:auth:account:delete` for `POST /internal/auth/delete-account`
- Add `skipReplayCheck?: boolean` (default `false`) to `VerifyInternalRequestInput` and `createInternalAuthMiddleware`:
  - `GET /internal/auth/session` sets `skipReplayCheck: true` to avoid a Redis write on every cookie-authenticated read. Ed25519 signature, `typ`, `iss`/`aud`, 30-second TTL, `htm`/`htu`/`bsh`, and scope checks still run.
  - `POST /internal/auth/delete-account` keeps Redis `jti` single-use replay protection enabled.

### 2. Resource API Account Deletion Orchestration

- Add `POST /api/v1/account/delete` in `server/apps/api/src/routes/account.ts`:
  - Runs `authGuard` to require an authenticated, non-banned user.
  - Validates the request body with `strictObject({ confirm: literal(true) })`.
  - Checks `revenuecatSubscriber.hasRenewingSubscription(user.id)` locally and returns `409 SUBSCRIPTION_ACTIVE` before touching Auth.
  - Calls `POST /internal/auth/delete-account` on Auth (`AUTH_SERVER_INTERNAL_URL ?? AUTH_SERVER_URL`) with a signed Ed25519 S2S token and forwards the end-user `authorization`, `cookie`, `origin`, `referer`, and `sec-fetch-site` headers.
  - Forwards Auth's expired `Set-Cookie` headers and returns `200 { success: true, message: 'User deleted' }`.
  - Maps Auth `401` to `401`, Auth `403 SESSION_NOT_FRESH` to `403 SESSION_NOT_FRESH`, other Auth `403` to `403`, and upstream failures to `502`.
- Sign `GET /internal/auth/session` in `server/apps/api/src/libs/request-auth.ts` with `INTERNAL_SCOPES.AUTH_SESSION_READ`.
- Remove `POST /internal/auth/user-deletion/check` and the `/internal/*` bypass from `server/apps/api`.

### 3. Auth Internal Deletion Execution and Cleanup

- Remove `RESOURCE_SERVER_URL`, `src/resource-api.ts`, `src/plugins/account-deletion.ts`, `user.deleteUser`, and the `/delete-user` hook from `server/apps/auth`.
- Add `POST /internal/auth/delete-account` on Auth protected by `createInternalAuthMiddleware` (`internal:auth:account:delete`, replay check enabled):
  - Validates `{ userId }` with `strictObject`.
  - Verifies the forwarded end-user credential as an authoritative active session:
    - Bearer JWT requires valid OIDC signature plus an active, unexpired database `session` row matching `sid` and `sub`.
    - Cookie mode requires trusted browser origin (`Origin` / `Referer` / `Sec-Fetch-Site`) and an active database session.
  - Confirms `resolvedSession.user.id === userId` to prevent confused-deputy deletion.
  - Enforces session freshness (`Date.now() - session.createdAt < 5 minutes`), returning `403 SESSION_NOT_FRESH` otherwise.
  - Runs the same idempotent cleanup order: revoke external social OAuth authorizations, publish `user.deleted` (`user-deletion:<userId>`) to `account-events`, delete DB sessions and user row, and append expired Better Auth `Set-Cookie` headers (`Max-Age=0`).

### 4. Sequence Diagram

```mermaid
sequenceDiagram
  participant U as Client (Web / Desktop / Pocket)
  participant A as Resource API
  participant RC as RevenueCat API
  participant AU as Auth Service
  participant R as Redis Streams

  U->>A: POST /api/v1/account/delete { confirm: true }
  A->>A: authGuard + Valibot strictObject
  A->>RC: hasRenewingSubscription(userId)
  alt Active renewing subscription
    RC-->>A: true
    A-->>U: 409 SUBSCRIPTION_ACTIVE
  else No renewing subscription
    RC-->>A: false
    A->>AU: POST /internal/auth/delete-account (Ed25519 S2S JWT + forwarded user headers)
    AU->>AU: Verify S2S JWT + jti + authoritative fresh session (< 5m) + userId match
    AU->>AU: Revoke social OAuth tokens
    AU->>R: XADD account-events user.deleted
    AU->>AU: Delete sessions and user row
    AU-->>A: 200 { success: true } + Set-Cookie Max-Age=0
    A-->>U: 200 { success: true } + Set-Cookie Max-Age=0
  end
```

### 5. Frontend Account Settings Switch

- Update `packages/stage-pages/src/pages/settings/account/account-settings-page.vue` to call `POST /api/v1/account/delete` on `SERVER_URL` using direct `fetch`.
- Keep the direct `fetch` invariant (never `authedFetch`): a `401` means the credential lacks an active session, and refreshing an access token cannot restore freshness.
- Read `@proj-airi/http-shared` `error` codes (`SESSION_NOT_FRESH`, `SUBSCRIPTION_ACTIVE`) while keeping the existing dialog UX unchanged.

## Affected Modules

```text
server/
  docker-compose.yaml                             # Swap dev Ed25519 keys, drop RESOURCE_SERVER_URL
  README.md                                       # Update unidirectional API -> Auth contract
  docs/ai/adr/
    2026-12-02-account-deletion-orchestration.md  # This ADR
  packages/internal-auth-shared/src/
    types.ts                                      # Replace scope with AUTH_SESSION_READ & AUTH_ACCOUNT_DELETE
    verifier.ts                                   # Support skipReplayCheck
    middleware.ts                                 # Forward skipReplayCheck
    internal-auth.test.ts                         # Scope and replay-skip tests
  apps/auth/src/
    env.ts                                        # INTERNAL_AUTH_PUBLIC_JWKS, remove RESOURCE_SERVER_URL
    auth.ts                                       # Remove deleteUser, accountDeletion plugin, resourceApi
    internal-account-deletion.ts                  # Authoritative fresh-session check, deletion, cookie clearing
    routes.ts                                     # Protect /internal/auth/session and mount /internal/auth/delete-account
    server.ts                                     # Wire internalAuthVerifier, socialAuthorization, accountEvents
    resource-api.ts                               # Deleted
    plugins/account-deletion.ts                   # Deleted
  apps/api/src/
    libs/env.ts                                   # INTERNAL_AUTH_PRIVATE_KEY
    libs/request-auth.ts                          # Sign GET /internal/auth/session
    middlewares/auth.ts                           # Thread internalRequestSigner
    services/adapters/auth-internal.ts            # Signed client for POST /internal/auth/delete-account
    routes/account.ts                             # POST /api/v1/account/delete orchestrator
    routes/internal-auth.ts                       # Deleted
    app.ts                                        # Wire signer, authInternalClient, /api/v1/account
packages/stage-pages/src/pages/settings/account/
  account-settings-page.vue                       # Call POST /api/v1/account/delete
  account-settings-page.browser.test.ts           # Assert new endpoint and error contract
```

## Non-Goals

- Changing the account deletion confirmation dialog UI or copy.
- Removing `apps/ui-server-auth/src/pages/delete-account.vue` or `sendDeleteAccountVerification` in this PR if any static page routes still point to it.
- Changing Redis Stream consumer logic added in PR #3662.

## Operational Rollout Notes

Before deploying this change to Railway:

1. Generate or reuse an Ed25519 key pair for `service:airi-api`.
2. Set `INTERNAL_AUTH_PRIVATE_KEY` on `ts-api` and `INTERNAL_AUTH_PUBLIC_JWKS` on `auth-server`.
3. Remove `RESOURCE_SERVER_URL` and `INTERNAL_AUTH_PRIVATE_KEY` from `auth-server`, and remove `INTERNAL_AUTH_PUBLIC_JWKS` from `ts-api`.
4. Deploy `auth-server` and `ts-api` together so signed `GET /internal/auth/session` and `POST /internal/auth/delete-account` match immediately.
5. Old mobile or desktop binaries that still call `/api/auth/delete-account` receive `404` after deployment and must update to a release that calls `/api/v1/account/delete`.

## Test Plan

- `@proj-airi/internal-auth-shared`: verify `AUTH_SESSION_READ` and `AUTH_ACCOUNT_DELETE` scopes and `skipReplayCheck` behavior.
- `@proj-airi/auth-server`: verify S2S auth and replay protection on `/internal/auth/delete-account`, S2S auth without replay write on `/internal/auth/session`, authoritative session checks (cookie, OIDC JWT with active `sid`, rejected JWT without `sid`, stale session `403 SESSION_NOT_FRESH`, untrusted origin `403`, mismatched `userId` `403`, deletion order, cookie expiry, and retry safety on revocation or Redis failure).
- `@proj-airi/api-server`: verify signed `GET /internal/auth/session` requests, `POST /api/v1/account/delete` auth guard, body validation, RevenueCat `409 SUBSCRIPTION_ACTIVE` pre-check before Auth call, forwarded headers and `Set-Cookie`, Auth error mapping (`401`, `403 SESSION_NOT_FRESH`, `502`), and `404` on removed `/internal/auth/user-deletion/check`.
- `@proj-airi/stage-pages`: run `account-settings-page.browser.test.ts` in browser Vitest to verify `/api/v1/account/delete` payload, headers, no-refresh-on-401 invariant, `SESSION_NOT_FRESH`, and `SUBSCRIPTION_ACTIVE`.

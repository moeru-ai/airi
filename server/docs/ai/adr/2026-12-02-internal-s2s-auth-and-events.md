# Internal S2S authentication and event-driven Auth boundaries

Status: accepted

## Context

The resource API exposes `/internal/auth/*` on the same HTTP listener as public routes.
Before this change, `/internal/auth/*` had no application authentication.
Protection depended only on edge path blocking in Caddy and the Railway private network.
Any edge misconfiguration or compromised private workload can call `/internal/auth/*` without proof of caller identity.

The Auth service also calls `/internal/auth/*` over synchronous HTTP for three different workloads:

- `POST /internal/auth/user-deletion/check` checks RevenueCat for an active renewing subscription.
- `POST /internal/auth/user-deletion` runs API soft deletes and publishes `user.deleted` to `account-events`.
- `POST /internal/auth/events` forwards `user_signed_up` to product analytics.

Only `/user-deletion/check` needs a synchronous pre-condition response.
The other two routes create unnecessary synchronous coupling from Auth to the resource API.

## Decision

### 1. Zero-trust S2S authentication on `/internal/*`

Create `@proj-airi/internal-auth-shared` under `server/packages/internal-auth-shared`.
Protect every remaining `/internal/*` route with short-lived, request-bound Ed25519 JWTs.

- Header: `X-Internal-Authorization: Bearer <jwt>`.
- Signature algorithm: `EdDSA` with Ed25519 OKP keys.
- Explicit media type header: `typ: "airi-internal+jwt"`.
- Claims: `iss`, `sub`, `aud`, `iat`, `exp`, `jti`, `scope`, `htm`, `htu`, and `bsh`.
- Lifetime: 30 seconds by default, with a 60-second verifier maximum and 5-second clock tolerance.
- Request binding: `htm` matches the uppercase HTTP method, `htu` matches the pathname and query string, and `bsh` matches the base64url SHA-256 digest of the raw body bytes.
- Replay protection: the API stores each `jti` in Redis with `SET internal:jti:<jti> 1 EX 60 NX` and rejects duplicates.
- Token isolation: S2S keys are separate from Better Auth OIDC user keys.
- Middleware isolation: user `sessionMiddleware` skips `/internal/*`.
- Fail-closed policy: missing keys, invalid signatures, wrong `typ`, wrong `aud`, missing scopes, body mismatches, or replayed `jti` values reject the request with `401` or `403`.
- Key rotation: the API loads `INTERNAL_AUTH_PUBLIC_JWKS` as a JWKS set keyed by `kid`. Auth signs with `INTERNAL_AUTH_PRIVATE_KEY`, which includes its `kid`.

### 2. Shared Redis Streams and event-driven Auth handoff

Extract Redis Streams infrastructure and shared stream contracts into `@proj-airi/redis-stream-shared` under `server/packages/redis-stream-shared`.

- `account-events` keeps its existing cross-repository contract with Cloud (`proj-airi/backend`): `subscription.renewed`, `subscription.payment_failed`, and `user.deleted` (`version: 1`, `id: user-deletion:<userId>`, payload `{ userId }`).
- `auth-events` carries Auth funnel facts (`user.signed_up`, `version: 1`, `id: user-signup:<userId>`, payload `{ userId, source }`). A separate stream avoids unknown-event warnings in Cloud.

Move event production to the owning service:

- Auth publishes `user.deleted` directly to `account-events` during `deleteUser.beforeDelete`, after subscription check and external OAuth revocation. A publish failure aborts deletion before Better Auth deletes the user row.
- Auth publishes `user.signed_up` to `auth-events` during `user.create.after`. Publish failures log a warning and never block signup.
- Remove `POST /internal/auth/user-deletion` and `POST /internal/auth/events` from the API.
- Keep `POST /internal/auth/user-deletion/check` as the single synchronous internal route, protected by `@proj-airi/internal-auth-shared`.

### 3. In-process API stream consumers and graceful shutdown

Run API stream consumers inside `@proj-airi/api-server` rather than a separate Railway worker service.
Current consumer workloads are low-frequency, short IO operations that reuse existing domain services and database pools.
Keep consumer assembly isolated under `server/apps/api/src/consumers/index.ts` with no Hono imports, so a future standalone worker entry point can reuse it directly.

- `api-user-deletion` consumer group reads `account-events` and calls `userDeletionService.softDeleteAll` for `user.deleted`.
- `api-auth-events` consumer group reads `auth-events` and calls `productEventService.track` for `user.signed_up`, using `entry.id` as `eventId`.
- Remove `createUserDeletedEventHandler` from `userDeletionService` so consumption cannot republish `user.deleted`.
- Each replica derives its consumer name from `RAILWAY_REPLICA_ID` when present, or a process-unique fallback ID.
- Register both consumers with `injeca` lifecycle hooks (`on('start')` and `on('stop')`).
- Add `SIGTERM` and `SIGINT` handlers in `server/apps/api/src/server.ts` to close the HTTP listener and call `injeca.stop()` before exit.

## Scope

- New workspace package `server/packages/internal-auth-shared`
- New workspace package `server/packages/redis-stream-shared`
- Internal route hardening and route removal in `server/apps/api`
- In-process Redis Stream consumers and graceful shutdown in `server/apps/api`
- Signed internal check client and direct stream publishing in `server/apps/auth`
- Dockerfiles, local Compose configuration, and backend documentation

## Non-goals

- Invert account-deletion orchestration from Auth to API (remains an optional future phase)
- Split a standalone Railway worker service
- Add a separate internal TCP listener port in `proj-airi/airi-railway`
- Change the `account-events` wire contract consumed by Cloud (`proj-airi/backend`)

## Module dependencies

```mermaid
flowchart LR
  Auth[server/apps/auth] -->|signed POST /internal/auth/user-deletion/check| InternalRoute[api/routes/internal-auth]
  Auth -->|signInternalRequest| InternalAuth[packages/internal-auth-shared]
  InternalRoute -->|requireInternalAuth| InternalAuth
  InternalRoute --> ReplayStore[(Redis internal:jti)]
  InternalRoute --> RevenueCat[RevenueCat Subscriber]

  Auth -->|XADD user.deleted| AccountStream[(Redis account-events)]
  Auth -->|XADD user.signed_up| AuthStream[(Redis auth-events)]
  Auth --> StreamPkg[packages/redis-stream-shared]

  ApiConsumers[api/consumers] --> StreamPkg
  ApiConsumers -->|XREADGROUP api-user-deletion| AccountStream
  ApiConsumers -->|XREADGROUP api-auth-events| AuthStream
  ApiConsumers --> Deletion[UserDeletionService]
  ApiConsumers --> ProductEvents[ProductEventService]

  Cloud[Cloud proj-airi/backend] -->|XREADGROUP cloud-inbox| AccountStream
```

## Affected files

```text
server/
  docker-compose.yaml
  README.md
  docs/ai/adr/
    2026-12-02-internal-s2s-auth-and-events.md
  packages/
    internal-auth-shared/
      package.json
      tsconfig.json
      vitest.config.ts
      README.md
      src/
        index.ts
        types.ts
        keys.ts
        signer.ts
        verifier.ts
        middleware.ts
        internal-auth.test.ts
    redis-stream-shared/
      package.json
      tsconfig.json
      vitest.config.ts
      README.md
      src/
        index.ts
        stream.ts
        stream.test.ts
        stream-consumer.ts
        stream-consumer.test.ts
        streams/
          account-events.ts
          account-events.test.ts
          auth-events.ts
          auth-events.test.ts
        tests/
          redis.ts
          redis-stream-groups.ts
  apps/
    api/
      Dockerfile
      package.json
      README.md
      AGENTS.md
      src/
        app.ts
        server.ts
        consumers/
          index.ts
          index.test.ts
        libs/
          env.ts
          tests/env.test.ts
        routes/
          internal-auth.ts
          internal-auth.test.ts
          revenuecat/
            index.ts
            operations/webhook.ts
            route.test.ts
    auth/
      Dockerfile
      package.json
      README.md
      src/
        auth.ts
        env.ts
        resource-api.ts
        server.ts
        tests/
          account-deletion.test.ts
          auth.test.ts
          confirmed-account-deletion.test.ts
          resource-api.test.ts
          social-authorization.test.ts
```

## Request and event sequences

### Signed deletion pre-check

```mermaid
sequenceDiagram
  participant A as Auth service
  participant S as internal-auth-shared
  participant API as API /internal/auth
  participant R as Redis
  participant RC as RevenueCat
  A->>S: Sign POST + path + raw body SHA-256
  A->>API: POST /internal/auth/user-deletion/check + X-Internal-Authorization
  API->>S: Verify EdDSA signature, typ, aud, scope, htm, htu, bsh
  API->>R: SET internal:jti:<jti> 1 EX 60 NX
  alt invalid token, wrong scope, tampered body, or replay
    API-->>A: 401 or 403 ApiError
  else valid
    API->>RC: hasRenewingSubscription(userId)
    alt renewing subscription active
      API-->>A: 409 SUBSCRIPTION_ACTIVE
    else deletable
      API-->>A: 200 { deletable: true }
    end
  end
```

### Event-driven deletion and signup

```mermaid
sequenceDiagram
  participant A as Auth service
  participant R as Redis Streams
  participant C as API consumers
  participant Cloud as Cloud inbox consumer
  A->>R: XADD account-events user.deleted (id = user-deletion:<userId>)
  A->>A: Delete user and sessions
  par API cleanup
    C->>R: XREADGROUP api-user-deletion
    C->>C: userDeletionService.softDeleteAll(userId)
    C->>R: XACK
  and Cloud cleanup
    Cloud->>R: XREADGROUP cloud-inbox
    Cloud->>Cloud: Delete inbox notifications
    Cloud->>R: XACK
  end
```

## Rollout and key rotation

1. Generate an Ed25519 key pair with `generateInternalKeyPair(kid)`.
2. Set `INTERNAL_AUTH_PUBLIC_JWKS` on `ts-api` and deploy `ts-api` first. This creates the `api-user-deletion` and `api-auth-events` consumer groups before Auth publishes.
3. Set `INTERNAL_AUTH_PRIVATE_KEY` on `auth-server` and deploy `auth-server`.
4. To rotate keys without downtime, add the new public JWK to `INTERNAL_AUTH_PUBLIC_JWKS` on `ts-api`, deploy `ts-api`, switch `INTERNAL_AUTH_PRIVATE_KEY` on `auth-server`, deploy `auth-server`, and then remove the old public JWK from `ts-api`.

## Test plan

- Test Ed25519 sign and verify round-trips, key rotation by `kid`, tampered method/path/query/body rejection, expired token rejection, replay `jti` rejection, missing scope `403`, wrong audience `401`, and user OIDC JWT rejection in `@proj-airi/internal-auth-shared`.
- Test stream publishing, consumer group delivery, retries, dead-letter handling, and `account-events` / `auth-events` schemas in `@proj-airi/redis-stream-shared`.
- Test `POST /internal/auth/user-deletion/check` authentication, replay rejection, `sessionMiddleware` bypass, and removed routes (`404`) in `@proj-airi/api-server`.
- Test API consumers for `user.deleted` and `user.signed_up` and graceful shutdown wiring in `@proj-airi/api-server`.
- Test signed `checkUserDeletion` requests, direct `user.deleted` publishing (including publish-failure abort), and best-effort `user.signed_up` publishing in `@proj-airi/auth-server`.
- Run typecheck, unit tests, and repository lint across every modified workspace.

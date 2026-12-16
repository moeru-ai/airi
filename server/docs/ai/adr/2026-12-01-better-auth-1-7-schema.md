# Upgrade Better Auth to 1.7 and extend OAuth schema

Status: proposed

## Decision

Upgrade `better-auth`, `@better-auth/drizzle-adapter`, `@better-auth/oauth-provider`, and the Better Auth CLI package (`auth`) to `^1.7.28`.
Extend `server/packages/auth-shared/src/schema.ts` and add Drizzle migration `0037` with the tables and columns that Better Auth 1.7 requires.
Keep `oauth_client.public` and `oauth_client.type` nullable during rolling deployments from 1.6.x, and backfill `oauth_client.application_type` from `type`.
Enable `refreshTokenReuseInterval: 30` on `oauthProvider` so concurrent or retried refresh requests replay the rotated token response instead of invalidating the token family.
Update `/unlink-account` callers to send the Better Auth account row `id` as `accountId`, and update the Steam plugin to use `generateState` and `findAccountByKey`.

## Scope

- Unpin Better Auth packages in `pnpm-workspace.yaml`, replace deprecated `@better-auth/cli` with `auth`, align `jose` in the catalog, and scope `zod@^4.6.7` to `@proj-airi/auth-server` so `@proj-airi/core-agent` keeps `zod@4.4.3`.
- Add `jwks` columns (`alg`, `crv`), `oauth_client` columns (`client_discovery_id`, `client_credentials_scopes`, `backchannel_logout_uri`, `backchannel_logout_session_required`, `application_type`, `jwks`, `jwks_uri`, `dpop_bound_access_tokens`), `oauth_refresh_token` rotation and replay columns, `oauth_access_token` columns, `oauth_consent` columns, and new tables (`oauth_resource`, `oauth_client_resource`, `oauth_client_assertion`).
- Populate `applicationType` alongside `type` and `public` in `seedTrustedClients`, seed the `oauth_resource` row for `PUBLIC_URL`, and link all three trusted clients in `oauth_client_resource`.
- Replace `validAudiences` with `resources: [env.PUBLIC_URL]`, enable `enforcePerClientResources: true`, allow registered localhost HTTP callbacks via `allowInsecureRedirectUri`, and set `refreshTokenReuseInterval: 30` in `createAuth`.
- Update `StoredJwkRowSchema` in `oidc-jwt-bearer.ts` to accept nullable `alg` and `crv` columns from PostgreSQL `jwks` rows.
- Update `useLinkedAccounts` to pass `linkedAccount.id` to `unlinkAccount({ accountId })`.
- Update the Steam plugin and its tests to call `generateState(ctx, options?)` and `internalAdapter.findAccountByKey`.

## Non-goals

This change does not drop the legacy `oauth_client.public` and `oauth_client.type` columns. A follow-up migration removes them after every auth instance runs 1.7 or newer.
This change does not alter client-side token refresh locking or cross-tab leader election.

## Modules

```mermaid
flowchart LR
  Clients["Stage UI and Auth UI"] --> AuthServer["Auth server"]
  AuthServer --> AuthShared["Auth shared schema"]
  AuthServer --> BetterAuth["Better Auth 1.7.28"]
  ApiServer["API server migrations"] --> AuthShared
  ApiServer --> DB[(PostgreSQL)]
  AuthServer --> DB
```

```text
packages/stage-ui/src/composables/
├── use-linked-accounts.ts
└── use-linked-accounts.test.ts
server/
├── packages/auth-shared/src/schema.ts
├── apps/auth/
│   ├── package.json
│   └── src/
│       ├── auth.ts
│       ├── plugins/oidc-jwt-bearer.ts
│       ├── plugins/steam.ts
│       └── tests/
│           ├── oauth-resource-refresh.test.ts
│           └── steam.test.ts
├── apps/api/drizzle/
│   ├── 0037_better_auth_1_7.sql
│   └── meta/
└── docs/ai/adr/2026-12-01-better-auth-1-7-schema.md
```

## Sequence

```mermaid
sequenceDiagram
  participant C1 as Client request 1
  participant C2 as Client request 2
  participant Auth as Auth server
  participant DB as PostgreSQL
  C1->>Auth: POST /oauth2/token with refresh token R1
  Auth->>DB: Mark R1 rotated with 30s replay expiry and create R2
  Auth->>DB: Store encrypted rotation replay response on R1
  Auth-->>C1: Return access token and R2
  C2->>Auth: Concurrent retry with R1 within 30s
  Auth->>DB: Load R1 and verify rotation_replay_expires_at
  Auth-->>C2: Replay encrypted response without revoking R2
```

## Tests

- Run typecheck on `@proj-airi/auth-shared`, `@proj-airi/auth-server`, `@proj-airi/api-server`, `@proj-airi/ui-server-auth`, `@proj-airi/stage-ui`, `@proj-airi/stage-pages`, and `@proj-airi/stage-web`.
- Run the full `@proj-airi/auth-server` Vitest suite, including Steam, account deletion, and OAuth provider tests against PGlite.
- Run `@proj-airi/api-server` auth schema contract and auth tests.
- Run `@proj-airi/stage-ui` and `@proj-airi/stage-pages` linked-account unit and browser tests, verifying `unlinkAccount` sends the Better Auth row `id`.
- Run ESLint across all changed files.

# Add User Account Type and Internal Metadata

- Status: Accepted
- Date: 2026-12-06
- Scope: `server/packages/auth-shared`, `server/apps/auth`, `server/apps/api`

## Decision

Add two internal-only columns to the shared `user` table:

- `account_type` (`text`, not null, default `'user'`, indexed): classifies an account as `'user'` or `'bot'`.
- `metadata` (`jsonb`, nullable): stores flexible operator and catalog metadata for internal backends.

Both fields are private to internal services and the management backend. End-user clients cannot write or read either field.

Bot accounts exist for internal marketplace publishing and catalog attribution. They have no password or social account, cannot create end-user sessions, and do not receive outbound email.

## Architecture and Boundaries

```mermaid
flowchart LR
  Admin["Admin Backend"] -->|"Writes account_type, metadata\n(shared Postgres user table)"| PG[("PostgreSQL\npublic.user")]
  Auth["server/apps/auth"] -->|"Declares hidden schema\nBlocks bot sign-in & email"| PG
  API["server/apps/api"] -->|"Owns Drizzle migration\nStrips internal fields on auth"| PG
  Auth -->|"AuthSession (public fields only)"| Client["End-User Clients"]
  API -->|"AuthSession (public fields only)"| Client
```

```mermaid
sequenceDiagram
  participant C as End-User Client
  participant AU as Auth Service
  participant DB as PostgreSQL (user)
  participant EM as Email Service

  C->>AU: POST /api/auth/check-email
  AU->>DB: Select id, email_verified, account_type
  alt account_type == "bot"
    AU-->>C: 200 { exists: false, hasPassword: false, emailVerified: false }
  else account_type == "user"
    AU-->>C: 200 { exists, hasPassword, emailVerified }
  end

  C->>AU: Session creation or JWT auth
  AU->>DB: Load user row
  alt account_type == "bot"
    AU-->>C: Reject session (FORBIDDEN / unauthenticated)
  else account_type == "user"
    AU-->>C: Project public AuthSession user fields only
  end

  AU->>EM: Send transactional email
  alt Recipient uses @bot.airi.internal
    EM-->>AU: Log warning and skip Resend
  else Regular address
    EM-->>AU: Deliver through Resend
  end
```

## Scope

- Add `account_type`, `metadata`, and `user_account_type_idx` to `server/packages/auth-shared/src/schema.ts`.
- Export `USER_ACCOUNT_TYPES`, `BOT_EMAIL_DOMAIN`, `isBotAccount`, `isBotEmailAddress`, and `toPublicAuthUser` from `server/packages/auth-shared`.
- Register `botAccountGuard()` in `server/apps/auth` so `better-auth generate` keeps both fields with `input: false` and `returned: false`, and session creation fails for bot accounts.
- Strip `accountType` and `metadata` in `server/apps/auth/src/routes.ts` and `server/apps/api/src/libs/request-auth.ts`, and reject bot principals on end-user auth paths.
- Block outbound Resend calls for `@bot.airi.internal` addresses in `server/apps/auth/src/email.ts`.
- Add Drizzle migration `server/apps/api/drizzle/0038_user_account_type_metadata.sql`.

## Non-Goals

- Public endpoints for creating or managing bot accounts. The private management backend owns bot provisioning and metadata edits.
- Bot authentication tokens or service credentials. Internal publishing attributes resources to bot user IDs without end-user sign-in.
- Exposing `accountType` or `metadata` to clients or OIDC userinfo responses.

## Affected Files

```text
server/
  docs/ai/adr/
    2026-12-06-user-account-type-and-metadata.md
  packages/auth-shared/src/
    schema.ts
    session.ts
  apps/auth/src/
    auth.ts
    email.ts
    routes.ts
    plugins/bot-account-guard.ts
    tests/bot-account-guard.test.ts
    tests/email.test.ts
    tests/routes-check-email.test.ts
    tests/routes-oidc-token-auth.test.ts
  apps/api/
    drizzle/
      0038_user_account_type_metadata.sql
      meta/0038_snapshot.json
      meta/_journal.json
    src/libs/request-auth.ts
    src/libs/tests/request-auth.test.ts
    src/schemas/auth-schema-contract.test.ts
```

## Test Plan

- `@proj-airi/api-server`: verify Drizzle `user` columns and `request-auth` bot rejection and field stripping.
- `@proj-airi/auth-server`: verify `botAccountGuard` schema and session-create rejection, `check-email` bot hiding, `/get-session` field stripping, and `@bot.airi.internal` email blocking.
- Run workspace typechecks and lint in rc.

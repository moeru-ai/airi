# Disposable email registration blocking

Status: accepted

## Context

Unverified email accounts cannot sign in because Better Auth enforces `requireEmailVerification: true`.
Disposable email providers can still receive verification emails and complete sign-up, allowing automated account creation and hurting outbound mail reputation.
Blocking disposable email domains at registration stops new throwaway accounts while keeping all existing accounts untouched.

## Decision

- **Enforcement points**:
  - `databaseHooks.user.create.before` in `server/apps/auth/src/auth.ts` validates the email domain for every new user creation path (email/password sign-up, magic-link sign-up, and social OAuth sign-up).
  - `magicLink.sendMagicLink` checks whether the email already belongs to an existing user in `user`. If no user exists yet, it evaluates the domain policy before calling `EmailService.sendMagicLink` so no outbound mail is sent to blocked disposable domains.
- **Existing-account exemption**:
  - Existing users are never modified or blocked. Sign-in, password reset, session refresh, and magic-link login for an already-registered email bypass the registration policy.
- **Policy precedence**:
  1. System-allowed domains (`apple.placeholder.local`, `privaterelay.appleid.com`, `steam.placeholder.local`, `users.noreply.github.com`) are always allowed.
  2. Database allowlist overrides (`email_domain_rules.action = 'allow'`, matching exact domain or any parent domain with at least two labels) allow registration.
  3. Database manual blocklist overrides (`email_domain_rules.action = 'block'`, exact or parent domain) block registration.
  4. Bundled community disposable-email domain list (`disposable-email-domains-js`, CC0-1.0, synchronized via dependency update PRs rather than runtime external fetches) blocks registration.
  5. All other valid domains are allowed.
- **Persistence model**:
  - `@proj-airi/auth-shared` defines `email_domain_rules` (`domain` primary key, `action`, `note`, `updated_by`, `created_at`, `updated_at`), migrated by `server/apps/api/drizzle/0040_email_domain_rules.sql`.
- **Cache freshness and failure behavior**:
  - `createEmailDomainPolicy` caches the override snapshot in memory with a 60-second TTL and single-flight coalescing across concurrent requests.
  - If querying `email_domain_rules` fails (for example before migration `0040` finishes during a rolling deploy or on transient DB errors), the policy logs a warning, retains the last-known-good override snapshot (or empty overrides on cold start), retries after a 10-second backoff, and continues enforcing the bundled community blocklist without blocking normal registrations.
- **HTTP error contract and observability**:
  - Blocked registrations fail with HTTP `400 Bad Request` (`code: 'EMAIL_DOMAIN_NOT_SUPPORTED'`, neutral message `'This email address is not supported for registration. Please use a standard email address.'`). Using `400` rather than `403` prevents Better Auth 1.7's `/sign-up/email` handler from replacing a `403` hook error with a generic `200` duplicate-email response when `requireEmailVerification` is enabled.
  - Blocked attempts increment the OpenTelemetry counter `airi.auth.registration.email_blocked` with `{ domain, source, flow }` attributes only; full email addresses are never logged or attached to metrics.

## Scope

- `server/packages/auth-shared`: `email_domain_rules` table definition and exports.
- `server/apps/api`: Drizzle migration `0040_email_domain_rules.sql` and schema contract test.
- `server/apps/auth`: domain policy evaluator, Better Auth registration and magic-link hooks, OTel counter, and unit/PGlite integration tests.

## Non-goals

- Retroactively banning, deleting, or restricting existing user accounts.
- Blocking email updates on existing accounts.
- Fetching remote blocklists at runtime from external hosts.
- Adding management UI or operator write APIs to the public repository.

## Module dependencies

```mermaid
flowchart LR
  AuthShared["auth-shared: emailDomainRule"]
  ApiDrizzle["api: drizzle migration 0040"]
  Pkg["disposable-email-domains-js"]
  Policy["auth: email-domain-policy"]
  Otel["auth: otel AuthMetrics"]
  Auth["auth: createAuth hooks"]
  AuthShared --> ApiDrizzle
  AuthShared --> Policy
  Pkg --> Policy
  Otel --> Policy
  Policy --> Auth
```

## Affected files

```text
pnpm-workspace.yaml                                              # Catalog entry for disposable-email-domains-js
pnpm-lock.yaml                                                   # Lockfile update
server/
├── packages/auth-shared/src/
│   ├── email-domain-rules.ts                                    # Shared email_domain_rules Drizzle table
│   └── index.ts                                                 # Re-export email_domain_rules
├── apps/api/
│   ├── drizzle/0040_email_domain_rules.sql                      # Shared table migration
│   └── src/schemas/auth-schema-contract.test.ts                 # Shared table schema contract assertion
└── apps/auth/
    ├── package.json                                             # Add disposable-email-domains-js dependency
    └── src/
        ├── otel.ts                                              # airi.auth.registration.email_blocked counter
        ├── email-domain-policy.ts                               # Domain normalization, override cache, precedence
        ├── auth.ts                                              # Wire user.create.before and magicLink.sendMagicLink
        └── tests/email-domain-policy.test.ts                    # Unit and PGlite end-to-end tests
```

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant Auth as Better Auth (auth-server)
  participant Policy as EmailDomainPolicy
  participant DB as PostgreSQL
  participant Mail as EmailService

  alt Email + password sign-up
    Client->>Auth: POST /api/auth/sign-up/email
    Auth->>Policy: user.create.before(email)
    Policy->>DB: SELECT domain, action FROM email_domain_rules (cached 60s)
    alt Disallowed domain
      Policy-->>Auth: 400 EMAIL_DOMAIN_NOT_SUPPORTED (+ OTel counter)
      Auth-->>Client: 400 neutral error (no user row, no mail)
    else Allowed domain
      Auth->>DB: INSERT user
      Auth->>Mail: sendVerification
      Auth-->>Client: 200 verification required
    end
  else Magic-link sign-in
    Client->>Auth: POST /api/auth/sign-in/magic-link
    Auth->>DB: SELECT id FROM user WHERE email = normalized
    alt Existing user
      Auth->>Mail: sendMagicLink
      Auth-->>Client: 200 ok
    else New user
      Auth->>Policy: evaluate(email)
      alt Disallowed domain
        Policy-->>Auth: 400 EMAIL_DOMAIN_NOT_SUPPORTED (+ OTel counter)
        Auth-->>Client: 400 neutral error (no mail sent)
      else Allowed domain
        Auth->>Mail: sendMagicLink
        Auth-->>Client: 200 ok
      end
    end
  end
```

## Test plan

- Unit tests (`server/apps/auth/src/tests/email-domain-policy.test.ts`):
  - Domain normalization, email domain extraction, and parent-domain suffix expansion.
  - Precedence order: system domains > DB `allow` > DB `block` > community list (exact and subdomains).
  - 60-second override cache reuse and expiry refresh.
  - Graceful fallback to community blocklist when querying `email_domain_rules` fails.
  - Metric recording with `{ domain, source, flow }` and no full email address.
- PGlite integration tests (`server/apps/auth/src/tests/email-domain-policy.test.ts`):
  - `/api/auth/sign-up/email` with disposable email returns `400 EMAIL_DOMAIN_NOT_SUPPORTED`, creates no user row, and does not send verification mail.
  - `/api/auth/sign-up/email` succeeds when the domain is whitelisted in `email_domain_rules`.
  - `/api/auth/sign-in/magic-link` blocks new disposable emails with `400` before calling `sendMagicLink`, while still delivering magic links to existing legacy accounts with disposable emails.
- Schema contract test (`server/apps/api/src/schemas/auth-schema-contract.test.ts`):
  - Verifies `email_domain_rules` primary key, column names, and nullability.

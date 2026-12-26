# BFF Cookie Session Exchange Handoff in Auth Server

- Status: Accepted
- Date: 2026-12-02
- Scope: `server/apps/auth` (`plugins/bff-session-exchange.ts`), `apps/ui-server-auth`, `apps/stage-web`

## Context

`stage-web` runs on `https://airi.moeru.ai` and Cloudflare preview origins (`https://*.moeru-ai.workers.dev`), while `auth-server` and its social OAuth provider callbacks live on `https://api.airi.build` (`PUBLIC_URL`).

Because those hosts have different registrable domains, a Better Auth session cookie set on `api.airi.build` during social or email login is not visible to `airi.moeru.ai`. Changing external OAuth provider consoles for every preview hostname is not practical.

To let `stage-web` use a stateless same-origin Cloudflare Worker BFF with a first-party `HttpOnly` Better Auth session cookie, `auth-server` needs a safe, single-use handoff from an authenticated `api.airi.build` session to a trusted BFF origin.

## Decision

Add a Better Auth plugin (`bffSessionExchange`) mounted on `auth-server` with two HTTP endpoints under `/api/auth`:

1. `GET /api/auth/bff/authorize`:
   - Accepts `redirect_uri`, `state`, `code_challenge`, `code_challenge_method=S256`, and optional `provider` and `prompt=login`.
   - Validates that `redirect_uri` is an HTTP(S) URL whose path is `/api/auth/callback` (or `/bff/auth/callback` during rollout) and whose origin matches `PUBLIC_URL` or `getTrustedOrigin(origin, ADDITIONAL_TRUSTED_ORIGINS)`.
   - Reads the current Better Auth cookie session and verifies the session row exists in PostgreSQL, is unexpired, and belongs to a non-banned user.
   - If unauthenticated or `prompt=login`, redirects to standalone Auth UI (`/ui/sign-in`) with `bff=1` and the validated BFF parameters so social and email login return to `/api/auth/bff/authorize`.
   - If authenticated, inserts a single-use 60-second verification row into the existing `verification` table keyed by `bff-code:<sha256(code)>` storing `{ sessionId, userId, redirectUri, codeChallenge }`, then redirects to `${redirect_uri}?code=<code>&state=<state>`.
2. `POST /api/auth/bff/exchange`:
   - Accepts JSON `{ code, codeVerifier, redirectUri }` from the BFF Worker.
   - Re-validates `redirectUri` against the trusted BFF allowlist.
   - Atomically deletes the matching `verification` row (`DELETE ... RETURNING`) so every code is strictly single-use under concurrent requests.
   - Verifies the code is unexpired, `redirectUri` matches the stored URI, and `SHA-256(codeVerifier)` equals `codeChallenge` using constant-time comparison.
   - Re-reads the `session` and `user` rows from PostgreSQL and rejects deleted, expired, mismatched, or banned sessions with `401`.
   - Calls Better Auth's `setSessionCookie(ctx, { session, user })` so the Worker receives Better Auth's native signed `Set-Cookie` header and forwards it host-only to the browser.

## Flow

```mermaid
sequenceDiagram
  participant Browser as Browser (airi.moeru.ai)
  participant Worker as Cloudflare Worker BFF
  participant Auth as auth-server (api.airi.build)
  participant AuthUI as accounts.airi.build

  Browser->>Worker: GET /api/auth/login
  Worker-->>Browser: 302 /api/auth/bff/authorize + HttpOnly PKCE cookie
  Browser->>Auth: GET /api/auth/bff/authorize?redirect_uri=...&code_challenge=...
  alt Not signed in on api.airi.build
    Auth-->>Browser: 302 accounts.airi.build/ui/sign-in?bff=1&...
    Browser->>AuthUI: Complete Google / GitHub / Steam / email sign-in
    AuthUI-->>Browser: 302 /api/auth/bff/authorize?... (with api.airi.build session cookie)
  end
  Auth->>Auth: Store hashed 60s code in verification table
  Auth-->>Browser: 302 airi.moeru.ai/api/auth/callback?code=...&state=...
  Browser->>Worker: GET /api/auth/callback?code=...&state=... (with PKCE cookie)
  Worker->>Auth: POST /api/auth/bff/exchange { code, codeVerifier, redirectUri }
  Auth->>Auth: Atomic DELETE verification + verify PKCE + check session/ban
  Auth-->>Worker: 200 { ok: true } + Set-Cookie (Better Auth signed session)
  Worker-->>Browser: 302 returnTo + host-only Set-Cookie + clear PKCE cookie
```

## Boundaries and Invariants

- **No schema migration**: Reuses Better Auth's existing `verification` table with the `bff-code:` prefix and stores only the SHA-256 hash of each code.
- **Single-use consumption**: Atomic `DELETE ... RETURNING` prevents replay and concurrent double-exchange races.
- **Origin pinning**: Only HTTP(S) origins accepted by `getTrustedOrigin` (including `airi.moeru.ai`, `*.moeru-ai.workers.dev`, `localhost`, and `ADDITIONAL_TRUSTED_ORIGINS`) with exact path `/api/auth/callback` (or transitional `/bff/auth/callback`) can initiate or exchange codes.
- **Unified sign-out**: Because the exchanged cookie binds to the existing PostgreSQL session row, `POST /api/auth/sign-out` from the BFF origin deletes that row and invalidates both `airi.moeru.ai` and `api.airi.build` immediately.

## Test Plan

- `server/apps/auth/src/tests/bff-session-exchange.test.ts`:
  - Unauthenticated `/api/auth/bff/authorize` redirects to Auth UI with `bff=1` and `api_server_url`.
  - Untrusted `redirect_uri` is rejected with `400`.
  - Authenticated cookie session yields a code that exchanges once for a signed Better Auth `Set-Cookie` header, and a replay fails with `400`.
  - Wrong PKCE verifier fails with `400`, and a user banned between authorize and exchange fails with `401`.
- `apps/stage-web/src/worker/index.test.ts`:
  - Verifies `/bff/auth/login`, `/bff/auth/callback`, `Set-Cookie` domain stripping, protocol-relative `/cloud//...` rejection, and `duplex: 'half'` body forwarding.

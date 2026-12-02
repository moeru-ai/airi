# Cookie session and short-lived session JWT boundary

Status: accepted

## Context

`server/apps/api` currently authenticates requests only with `Authorization: Bearer` OIDC JWT access tokens. Browser clients (`apps/stage-web`) therefore run OIDC PKCE in the renderer, store rotating refresh tokens in `localStorage`, and coordinate cross-tab refreshes in JavaScript.

When `apps/stage-web` moves behind a same-origin BFF proxy, browsers can authenticate directly with Better Auth's `HttpOnly` session cookie. Two backend capabilities are needed first:

1. `server/apps/api` must accept Better Auth session cookies on HTTP and WebSocket upgrade requests without importing Better Auth or holding `BETTER_AUTH_SECRET`.
2. External Bearer-only resource services (such as `cloud.airi.build`) still need a short-lived signed JWT minted from an active cookie session without introducing rotating refresh tokens in the browser.

## Decision

Keep Better Auth strictly inside `server/apps/auth` and add two additive boundaries:

1. **Private cookie resolution (`GET /internal/auth/session` on `server/apps/auth`)**:
   - Mounted outside `/api/auth/*` so private service-to-service calls from `server/apps/api` over `AUTH_SERVER_INTERNAL_URL` do not consume the public auth IP rate limit.
   - Blocked from public traffic by the edge `/internal/* -> 404` rule.
   - Reads only the `Cookie` header (never `Authorization`), calls `auth.api.getSession` with `returnHeaders: true`, enforces `isUserBannedNow`, forwards refreshed `Set-Cookie` headers when renewal runs (or accepts `?disableRefresh=true` for callers without an HTTP cookie response channel), and returns a minimal Valibot-validated `{ userId, sessionId, createdAt, updatedAt, expiresAt }` payload or `401`.
2. **Cookie-only short-lived JWT endpoint (`POST /api/auth/session-jwt` on `server/apps/auth`)**:
   - Rejects cross-site requests by validating `Origin` and `Sec-Fetch-Site` against trusted origins.
   - Reads only the `Cookie` header (never `Authorization`) so an existing Bearer JWT cannot mint new JWTs.
   - Verifies an active, unbanned Better Auth cookie session and signs a 5-minute stateless JWT via Better Auth's `auth.api.signJWT` with the same `iss` (`${PUBLIC_URL}/api/auth`), `aud` (`PUBLIC_URL`), `sub`, `sid`, and JWKS key set used by OIDC access tokens.
3. **Cookie authentication in `server/apps/api`**:
   - `resolveRequestAuth` keeps `Authorization: Bearer` as the primary fast path.
   - When no Bearer header is present and a `better-auth.session_token` (or `__Secure-better-auth.session_token`) cookie is present, `resolveRequestAuth` enforces CSRF / CSWSH origin checks and resolves the session through `GET ${AUTH_SERVER_INTERNAL_URL ?? AUTH_SERVER_URL}/internal/auth/session`, loads the `user` row from PostgreSQL, and checks `isUserBannedNow`.
   - WebSocket upgrade routes (`/ws/chat`, `/ws/v2/chat`, `/api/v1/audio/speech/ws`) accept an authenticated cookie session on upgrade when `Origin` is trusted, while preserving existing `?token=` and `chat:authenticate` Bearer paths for native clients.

## Module dependency graph

```mermaid
flowchart LR
  WebBFF["apps/stage-web BFF (PR 3)"] -->|"Cookie + Origin"| ApiRoutes["server/apps/api routes & WS"]
  WebBFF -->|"Cookie -> POST /api/auth/session-jwt"| AuthRoutes["server/apps/auth routes"]
  ApiRoutes --> RequestAuth["server/apps/api/src/libs/request-auth.ts"]
  RequestAuth -->|"Bearer JWT"| JWKS["/api/auth/jwks"]
  RequestAuth -->|"Cookie -> GET /internal/auth/session"| AuthRoutes
  RequestAuth --> Postgres["PostgreSQL user table"]
  AuthRoutes --> BetterAuth["Better Auth (session + jwt plugin)"]
```

## Affected files

```text
server/
├── docs/ai/adr/
│   └── 2026-12-02-cookie-session-and-session-jwt-boundary.md
├── apps/auth/src/
│   ├── routes.ts
│   └── tests/
│       └── routes-cookie-session.test.ts
└── apps/api/src/
    ├── app.ts
    ├── middlewares/auth.ts
    ├── libs/
    │   ├── request-auth.ts
    │   └── tests/request-auth.test.ts
    └── routes/chat-ws/v2/
        ├── index.ts
        └── auth.test.ts
```

## Sequence diagram

```mermaid
sequenceDiagram
  participant B as Browser / Web BFF
  participant API as server/apps/api
  participant AUTH as server/apps/auth
  participant DB as PostgreSQL

  Note over B,DB: Path 1: Cookie-authenticated API or WebSocket request
  B->>API: Request with Cookie (better-auth.session_token) + trusted Origin
  API->>API: Verify CSRF / CSWSH origin rules
  API->>AUTH: GET /internal/auth/session (Cookie only)
  AUTH->>DB: Verify active Better Auth session and ban state
  AUTH-->>API: 200 { userId, sessionId, expiresAt, ... }
  API->>DB: Load user projection and re-check ban state
  API-->>B: Authenticated HTTP response or pre-authenticated WS peer

  Note over B,DB: Path 2: Mint short-lived JWT for Bearer-only upstream (cloud.airi.build)
  B->>AUTH: POST /api/auth/session-jwt (Cookie + trusted Origin)
  AUTH->>DB: Verify active Better Auth session and ban state
  AUTH->>AUTH: auth.api.signJWT (iss, aud, sub, sid, exp = 300s)
  AUTH-->>B: 200 { token, expiresIn: 300, expiresAt }
```

## Scope

- Additive `GET /internal/auth/session` and `POST /api/auth/session-jwt` routes in `server/apps/auth`.
- Additive cookie-session support and CSRF / CSWSH origin checks in `server/apps/api` HTTP middleware and WebSocket upgrade routes.
- Unit and route tests covering Bearer preservation, cookie resolution, ban enforcement, cross-site rejection, and pre-authenticated `/ws/v2/chat` peers.

## Non-goals

- Changing OIDC PKCE or Bearer JWT flows used by Electron, Capacitor, or existing Web deployments.
- Adding the Cloudflare Worker BFF proxy in `apps/stage-web` (delivered in PR 3).
- Moving Electron token storage to the main process (delivered in PR 2).
- Adding database migrations or new environment variables.

## Test plan

- `server/apps/auth/src/tests/routes-cookie-session.test.ts`:
  - `GET /internal/auth/session` resolves active cookies, ignores `Authorization: Bearer`, rejects banned users, and returns `401` when unauthenticated.
  - `POST /api/auth/session-jwt` mints a 5-minute JWT with matching `iss`/`aud`/`sub`/`sid`, ignores Bearer headers, rejects cross-site origins, and rejects banned or unauthenticated sessions.
- `server/apps/api/src/libs/tests/request-auth.test.ts`:
  - `resolveRequestAuth` keeps Bearer priority, skips internal calls for non-Better-Auth cookies, resolves Better Auth cookies via `AUTH_SERVER_INTERNAL_URL`, enforces CSRF/CSWSH origin rules on cookie mutations and WebSocket upgrades, rejects banned users, and propagates transient 5xx/network errors.
- `server/apps/api/src/routes/chat-ws/v2/auth.test.ts`:
  - Pre-authenticated cookie upgrade registers the chat peer on open without waiting for `chat:authenticate` and remains compatible with token-authenticated upgrades.

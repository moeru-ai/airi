# Platform-owned authentication across web, desktop, and mobile

Status: accepted

## Context

AIRI previously stored OIDC access, refresh, and ID tokens inside renderer `localStorage` and synchronized `useAuthStore` across windows through `pinia-plugin-synced`.

That design coupled security-sensitive refresh-token rotation to browser tab leadership election. When tabs slept, failed over, or opened across Electron `BrowserWindow` instances, concurrent rotations caused refresh-token reuse rejections (`invalid_grant`) and spurious logouts.

The server boundary in [`server/docs/ai/adr/2026-12-02-cookie-session-and-session-jwt-boundary.md`](../../server/docs/ai/adr/2026-12-02-cookie-session-and-session-jwt-boundary.md) adds Better Auth cookie session verification to `api-server` and cookie-only short-lived JWT issuance to `auth-server`.

## Decision

Each runtime owns authentication outside `pinia-plugin-synced` through a shared `AuthSessionBackend` contract in `packages/stage-ui/src/libs/auth-backend.ts`.

When an `AuthSessionBackend` is registered, `setupSynced` skips Pinia synchronization for `auth`, and `useAuthStore` mirrors read-only snapshots from the backend.

| Runtime | Owner | Credential storage | Transport |
| --- | --- | --- | --- |
| `stage-web` on Cloudflare Workers (`VITE_AUTH_MODE=bff`) | Stateless Cloudflare Worker BFF + Better Auth | First-party `HttpOnly` session cookie | Same-origin `/api/*`, `/ws/*`, `/cloud/*` (`credentials: 'include'`) |
| `stage-tamagotchi` (Electron desktop) | Singleton `ElectronMainAuthManager` in main process | OS keychain via Electron `safeStorage` (`0o600` file) | Eventa RPC from renderers; Bearer JWT to API and Cloud |
| `stage-pocket` and static web hosts (`VITE_AUTH_MODE=oidc`) | Single-WebView / fallback OIDC store | OIDC PKCE tokens | Bearer JWT to API and Cloud |

### Web BFF flow

1. `stage-web` navigates to `/api/auth/login`. The Worker stores a short-lived `HttpOnly` PKCE cookie scoped to `/api/auth/callback` and redirects to `api.airi.build/api/auth/bff/authorize`.
2. Users authenticate on `accounts.airi.build` with existing Google, GitHub, Apple, Steam, or email providers.
3. `auth-server` issues a single-use 60-second code and redirects to `/api/auth/callback`. The Worker exchanges the code with its PKCE verifier at `POST /api/auth/bff/exchange` and forwards Better Auth's signed `Set-Cookie` header host-only to the browser.
4. The Worker proxies `/api/*` and `/ws/*` with the browser cookie and rewrites sliding-window `Set-Cookie` renewals.
5. For `/cloud/*`, the Worker exchanges the cookie at `POST /api/auth/session-jwt` for a 5-minute RS256 JWT, strips the cookie, and sends `Authorization: Bearer <jwt>` to `cloud.airi.build`.

### Electron main-process ownership

1. `ElectronMainAuthManager` owns credential persistence, proactive refresh timers, single-flight 401 refresh serialization, and logout revocation.
2. Renderers receive read-only snapshots over `electronAuthSnapshotChanged`. Snapshots omit `refreshToken` and `idToken`.
3. Loopback OIDC sign-in confirms directly inside `ElectronMainAuthManager` and never sends raw refresh or ID tokens over IPC.
4. On first launch after upgrade, renderers migrate legacy `auth/v1/*` `localStorage` tokens into main `safeStorage` and clear `localStorage`.

## Consequences

- Web BFF tabs hold zero tokens in JavaScript or `localStorage`, and session sliding relies on Better Auth's PostgreSQL session store.
- Electron refresh rotation runs in one process with no cross-window locks or `pinia-plugin-synced` leader races.
- Cloudflare Workers requires zero KV namespaces, zero Durable Objects, and zero Worker secrets.
- Static builds without a Worker (for example HuggingFace Spaces) continue to run with `VITE_AUTH_MODE=oidc`.

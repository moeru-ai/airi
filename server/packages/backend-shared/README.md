# `@proj-airi/backend-shared`

Shared backend infrastructure for AIRI Node.js services (`server/apps/api` and `server/apps/auth`).

## What it does

- `@proj-airi/backend-shared/http`: shared `ApiError` model, Hono error handler, and typed JSON response helpers (`ok`, `created`, `noContent`, `list`, `paginated`).
- `@proj-airi/backend-shared/internal-auth`: zero-trust Ed25519 request-bound S2S JWT signing, verification, Redis `jti` replay protection, and Hono middleware.
- `@proj-airi/backend-shared/redis-stream`: typed Redis Streams producer, consumer group runner, dead-letter handling, and `account-events` / `auth-events` contracts.

## How to use it

Import from the subpath that matches the infrastructure domain:

```ts
import { createUnauthorizedError, ok } from '@proj-airi/backend-shared/http'
import { createInternalRequestSigner, INTERNAL_SCOPES } from '@proj-airi/backend-shared/internal-auth'
import { accountEventsStream, createStreamPublisher } from '@proj-airi/backend-shared/redis-stream'
```

## When to use it

- Use this package for infrastructure shared only across AIRI hosted backend services.

## When not to use it

- Do not import this package from browser, desktop, mobile, or external SDK packages.
- Keep Better Auth database schemas in `@proj-airi/auth-shared` and client WebSocket protocols in `@proj-airi/server-sdk-shared`.

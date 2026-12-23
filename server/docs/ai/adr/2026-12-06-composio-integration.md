# Composio Cloud Integration

Status: accepted

## Context

AIRI needs access to external personal assistant applications such as Gmail, Google Calendar, Notion, GitHub, and Slack. Maintaining direct scrapers or per-vendor OAuth integrations creates legal and maintenance risk.

Composio provides hosted OAuth connection management and a Tool Router session API scoped per user. Offering this integration only for signed-in AIRI Cloud accounts keeps API keys off the client, avoids a second settings database table, and lets Composio Cloud remain the single source of truth for each user's connected apps.

## Decision

### Server API (`server/apps/api`)

- Add `@composio/core` to `server/apps/api` through the pnpm workspace catalog.
- Add optional environment variables `COMPOSIO_API_KEY` and `COMPOSIO_BASE_URL` to `server/apps/api/src/libs/env.ts`.
  - When `COMPOSIO_API_KEY` is absent, `/api/v1/composio` stays mounted.
  - `GET /api/v1/composio/status` returns `{ available: false }`.
  - All other Composio proxy endpoints return `503 COMPOSIO_DISABLED`.
- Add `server/apps/api/src/services/adapters/composio.ts` to wrap `@composio/core` behind a typed adapter interface.
  - Sessions are created per AIRI `userId` with `sandbox: { enable: false }`.
  - Each `userId` caches its Composio `sessionId` in Redis (`composio:session:<userId>`) for six hours so replicas share one session.
  - If Composio rejects a cached session, the adapter evicts the Redis entry and creates a new session once.
- Keep no Postgres table for Composio. Connected apps live in Composio Cloud under each AIRI `userId`.
- Register a user-deletion handler in `app.ts` to clear the cached Redis session and delete the user's Composio connected accounts when the adapter is active.
- Mount authenticated routes at `/api/v1/composio`:
  - `GET /status`: returns `{ available }`.
  - `GET /toolkits`: lists session toolkits and connection states, returning `{ records, nextCursor, totalPages }`.
  - `POST /connections`: starts an OAuth link for one toolkit and returns `201` with `{ connectedAccountId, redirectUrl, toolkit }`. Validates `callbackUrl` as an `http:` or `https:` URL when provided.
  - `DELETE /connections/:connectedAccountId`: verifies ownership against the caller's connected accounts before calling Composio delete, then returns `204`. Returns `404` when the account does not belong to the caller.
  - `POST /tools/search`: proxies `session.search` for the caller with Valibot input validation and per-user rate limiting.
  - `POST /tools/execute`: proxies `session.execute` for the caller with Valibot input validation and per-user rate limiting.

### Client Integration and Rollout (`packages/stage-ui` and `packages/stage-pages`)

- Gate the module behind a Cloud rollout feature flag (`COMPOSIO_FLAG`, `key: 'composio'`, `availability: 'cloud'`, `defaultEnabled: false`). Disabled clients hide the module entry and make no requests to `/api/v1/composio/*`.
- Mount `composio_request_connection` with lightweight connection-guidance prompt as soon as the rollout flag is enabled, the user is signed in, and the server reports `available: true`, so chat can surface an inline connection card when the user asks for an unconnected app.
- Activate the full toolset (`composio_list_apps`, `composio_search_tools`, `composio_execute_tool`, and `composio_request_connection`) automatically once at least one external app is connected. Wrap returned external data in `<untrusted_content>` tags and mount the paired toolset prompt.

## Scope

- API server: Composio env config, adapter, stateless domain service, routes, rate limits, and user-deletion handler.
- Shared UI and pages: Cloud rollout flag, Hono RPC client service, Pinia store, LLM tools, settings module page, i18n keys (`en` and `zh-Hans`), and Histoire story.

## Non-goals

- Signed-out or local BYOK Composio access (offline and self-hosted users can use the existing MCP module).
- Composio Triggers and webhook ingestion.
- iOS (`airi-lite-ios`) and Kirie native UI changes.
- Admin dashboard management UI for Composio.

## Module dependency graph

```mermaid
graph LR
  Flag[stage-ui feature-flags: composio] --> ModulesList[stage-ui use-modules-list]
  Flag --> Settings[stage-pages settings/modules/composio]
  Flag --> Store[stage-ui stores/modules/composio]
  Settings --> CompUI[stage-ui components/modules/composio]
  CompUI --> Store
  Resolver[stage-ui tool-resolver] --> Tools[stage-ui tools/composio]
  Tools --> Store
  Store --> ClientSvc[stage-ui services/composio]
  ClientSvc --> ApiRoutes[api-server routes/composio]
  ApiRoutes --> DomainSvc[api-server services/domain/composio]
  DomainSvc --> Adapter[api-server services/adapters/composio]
  Adapter --> Redis[(Redis session cache)]
  Adapter --> SDK[@composio/core]
  Deletion[api-server user-deletion] --> DomainSvc
```

## Affected files

```text
server/apps/api/src/
├── app.ts
├── libs/env.ts
├── services/adapters/composio.ts
├── services/domain/composio/index.ts
└── routes/composio/
    ├── index.ts
    ├── schema.ts
    └── route.test.ts
packages/stage-ui/src/
├── components/modules/composio.vue
├── components/modules/composio.story.vue
├── components/modules/index.ts
├── composables/use-modules-list.ts
├── libs/feature-flags.ts
├── services/composio.ts
├── stores/ai/chat-llm/tool-resolver.ts
├── stores/chat.ts
├── stores/modules/composio.ts
├── stores/modules/composio.browser.test.ts
├── stores/modules/index.ts
└── tools/
    ├── composio.ts
    ├── composio.test.ts
    ├── icons.ts
    └── index.ts
packages/stage-pages/src/pages/settings/modules/composio.vue
packages/i18n/src/locales/
├── en/settings.yaml
└── zh-Hans/settings.yaml
```

## Sequence

```mermaid
sequenceDiagram
  participant U as User
  participant C as Client (stage-ui)
  participant A as API Server
  participant R as Redis
  participant S as Composio Cloud
  U->>C: Open Settings > Modules > Composio (flag enabled, signed in)
  C->>A: GET /api/v1/composio/status
  A-->>C: { available: true }
  C->>A: GET /api/v1/composio/toolkits
  A->>R: GET composio:session:{userId}
  alt Cache miss
    A->>S: composio.create(userId, sandbox disabled)
    S-->>A: sessionId
    A->>R: SET composio:session:{userId}
  end
  A->>S: session.toolkits(...)
  S-->>A: { records, nextCursor, totalPages }
  A-->>C: { records, nextCursor, totalPages }
  U->>C: Connect Gmail and send chat message
  C->>A: POST /api/v1/composio/tools/search
  A->>S: session.search(query, toolkits)
  S-->>A: matching tools and schemas
  A-->>C: search result
  C->>A: POST /api/v1/composio/tools/execute
  A->>S: session.execute(toolSlug, arguments)
  S-->>A: execution result
  A-->>C: execution result wrapped as untrusted content
```

## Test plan

- Server route and adapter tests (`server/apps/api/src/routes/composio/route.test.ts`, `server/apps/api/src/services/adapters/composio.test.ts`):
  - Status endpoint reports disabled state when `COMPOSIO_API_KEY` is absent, and proxy routes return `503 COMPOSIO_DISABLED`.
  - Authenticated toolkit listing, connection initiation, ownership-checked disconnection (rejecting foreign connected account IDs with `404`), tool search, tool execution, and user deletion cleanup.
  - Validation errors return `400 INVALID_REQUEST` for malformed payloads and invalid callback URLs.
- Client feature-flag, store, resolver, and tool tests:
  - `COMPOSIO_FLAG` starts disabled until Cloud grants rollout access.
  - Disabled flag or signed-out state makes no `/api/v1/composio/*` requests.
  - Tools and system prompt mount only when signed in, server is available, and at least one app is connected.
  - External tool outputs are wrapped in `<untrusted_content>`.
- Visual verification:
  - Histoire story for signed-out, empty, connected, and error states.

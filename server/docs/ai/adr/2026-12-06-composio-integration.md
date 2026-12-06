# Composio Integration and Dual-Track Tool Proxy

Status: accepted

## Context

AIRI needs access to external personal assistant applications such as Gmail, Google Calendar, Notion, GitHub, and Slack. Maintaining direct scrapers or per-vendor OAuth integrations creates legal and maintenance risk.

Composio provides hosted OAuth connection management and a Tool Router session API across external applications. AIRI serves two usage modes:

1. Signed-out local usage where a user supplies a personal Composio API key or connects through desktop MCP without an AIRI account.
2. Signed-in AIRI Cloud usage where the API server holds the official `COMPOSIO_API_KEY`, scopes sessions per AIRI user, and proxies tool discovery and execution across Web and Desktop clients.

## Decision

### Server API (`server/apps/api`)

- Add `@composio/core` to `server/apps/api` through the pnpm workspace catalog.
- Add optional environment variables `COMPOSIO_API_KEY` and `COMPOSIO_BASE_URL` to `server/apps/api/src/libs/env.ts`.
  - When `COMPOSIO_API_KEY` is absent, `/api/v1/composio` routes remain mounted.
  - `GET /api/v1/composio/status` returns `{ available: false }`.
  - All other Composio proxy endpoints return `503 COMPOSIO_DISABLED`.
  - User settings sync endpoints remain available because they store user-owned configuration in Postgres.
- Add `server/apps/api/src/services/adapters/composio.ts` to wrap `@composio/core` behind a typed adapter interface.
  - Sessions are created per AIRI `userId` with `sandbox: { enable: false }`.
  - Each `userId` caches its Composio `sessionId` in Redis (`composio:session:<userId>`) for six hours so replicas share one session.
  - If Composio rejects a cached session, the adapter evicts the Redis entry and creates a new session once.
- Add `user_composio_settings` in `server/apps/api/src/schemas/composio.ts` with a Drizzle migration.
  - Columns: `id`, `owner_id` (unique, no foreign key to `user.id` for soft-delete archival), `config` (envelope-encrypted JSON), `created_at`, `updated_at`, `deleted_at`.
  - Register a user-deletion handler in `app.ts` to soft-delete the settings row, clear the cached Redis session, and delete the user's Composio connected accounts when the adapter is active.
- Mount authenticated routes at `/api/v1/composio`:
  - `GET /status`: returns `{ available }`.
  - `GET /toolkits`: lists session toolkits and connection states, returning `{ records, nextCursor, totalPages }`.
  - `POST /connections`: starts an OAuth link for one toolkit and returns `201` with `{ connectedAccountId, redirectUrl, toolkit }`. Validates `callbackUrl` as an `http:` or `https:` URL when provided.
  - `DELETE /connections/:connectedAccountId`: verifies ownership against the caller's connected accounts before calling Composio delete, then returns `204`. Returns `404` when the account does not belong to the caller.
  - `POST /tools/search`: proxies `session.search` for the caller with Valibot input validation and per-user rate limiting.
  - `POST /tools/execute`: proxies `session.execute` for the caller with Valibot input validation and per-user rate limiting.
  - `GET /settings` and `PUT /settings`: read and upsert the caller's envelope-encrypted Composio preferences and optional BYOK configuration.

### Client Dual-Track Architecture (`packages/stage-ui` and `packages/stage-pages`)

- Support two independent tool sources behind one shared client adapter interface:
  - `cloud`: calls `/api/v1/composio/*` through the authenticated Hono client when signed in and the server reports `available: true`.
  - `local`: calls Composio's v3.1 REST API directly with the user's own API key and a device-local `localUserId`. Works without signing in to AIRI.
- Merge toolkits from both sources by normalized slug with deterministic precedence:
  1. Per-toolkit source override when that source has an active connection.
  2. Global preferred source (`cloud` or `local`) when active.
  3. The remaining active source.
- Compute migration candidates for signed-in users whose local BYOK account has connected apps that are not yet connected on AIRI Cloud. Keep local connections working until the user completes Cloud OAuth.
- Register three strict-schema tools in `resolveLlmTools`: `composio_list_apps`, `composio_search_tools`, and `composio_execute_tool`. Wrap returned external data in `<untrusted_content>` tags and mount the paired toolset prompt while configured.
- Add `composio` to `useSyncPreferencesStore` so signed-in devices merge local preferences and optional BYOK configuration with cloud settings without overwriting a working local key.

## Scope

- API server: Composio env config, Drizzle schema and migration, adapter, domain service, routes, rate limits, and user-deletion handler.
- Shared UI and pages: Composio services, merge policy, tools, Pinia store, settings module page, i18n keys (`en` and `zh-Hans`), data maintenance integration, and Histoire story.

## Non-goals

- Composio Triggers and webhook ingestion.
- Anonymous guest sessions backed by the server's `COMPOSIO_API_KEY`.
- iOS (`airi-lite-ios`) and Kirie native UI changes.
- Admin dashboard management UI for Composio.

## Module dependency graph

```mermaid
graph LR
  Settings[stage-pages settings/modules/composio] --> CompUI[stage-ui components/modules/composio]
  CompUI --> Store[stage-ui stores/modules/composio]
  Resolver[stage-ui tool-resolver] --> Tools[stage-ui tools/composio]
  Tools --> Store
  Store --> Merge[stage-ui services/composio-merge]
  Store --> ClientSvc[stage-ui services/composio]
  ClientSvc -->|cloud| ApiRoutes[api-server routes/composio]
  ClientSvc -->|local BYOK| ComposioREST[Composio v3.1 API]
  ApiRoutes --> DomainSvc[api-server services/domain/composio]
  DomainSvc --> Adapter[api-server services/adapters/composio]
  DomainSvc --> DB[(user_composio_settings)]
  Adapter --> Redis[(Redis session cache)]
  Adapter --> SDK[@composio/core]
  Deletion[api-server user-deletion] --> DomainSvc
```

## Affected files

```text
server/apps/api/
├── drizzle/0038_user_composio_settings.sql
└── src/
    ├── app.ts
    ├── libs/env.ts
    ├── schemas/composio.ts
    ├── schemas/index.ts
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
├── composables/data-maintenance-schemas.ts
├── composables/use-data-maintenance.ts
├── composables/use-modules-list.ts
├── services/composio.ts
├── services/composio-merge.ts
├── services/composio-merge.test.ts
├── stores/ai/chat-llm/tool-resolver.ts
├── stores/modules/composio.ts
├── stores/modules/composio.test.ts
├── stores/modules/index.ts
├── stores/sync-preferences.ts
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
  U->>C: Open Settings > Modules > Composio
  alt Signed out (Local BYOK)
    U->>C: Enter personal Composio API key
    C->>S: POST /api/v3.1/tool_router/session (x-api-key)
    S-->>C: session_id
    C->>S: GET /api/v3.1/tool_router/session/{id}/toolkits
    S-->>C: local toolkits and connections
  else Signed in (AIRI Cloud + optional Local BYOK)
    C->>A: GET /api/v1/composio/status and /settings
    A-->>C: available + synced settings
    C->>C: Merge local and cloud settings
    C->>A: GET /api/v1/composio/toolkits
    A->>R: GET composio:session:{userId}
    alt Cache miss
      A->>S: composio.create(userId, sandbox disabled)
      S-->>A: sessionId
      A->>R: SET composio:session:{userId}
    end
    A->>S: session.toolkits(...)
    S-->>A: cloud toolkits and connections
    A-->>C: { records, nextCursor, totalPages }
    C->>C: Merge cloud and local toolkits and detect migration candidates
  end
  U->>C: Send chat message needing an external app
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

- Server route and service tests (`server/apps/api/src/routes/composio/route.test.ts`):
  - Status endpoint reports disabled state when `COMPOSIO_API_KEY` is absent, and proxy routes return `503 COMPOSIO_DISABLED`.
  - Authenticated toolkit listing, connection initiation, ownership-checked disconnection (rejecting foreign connected account IDs with `404`), tool search, and tool execution.
  - Validation errors return `400 INVALID_REQUEST` for malformed payloads and invalid callback URLs.
  - Settings GET and PUT round-trip encrypted data and soft-delete on user deletion.
- Client merge, store, and tool unit tests:
  - Toolkit deduplication precedence (`override > preferredSource > fallback`) and migration candidate detection.
  - Settings merge on login preserves working local BYOK credentials.
  - Tool search and execution route to the resolved active source per toolkit, never double-execute, and wrap external outputs in `<untrusted_content>`.
- Visual verification:
  - Histoire story for loading, empty, error, signed-out BYOK, and signed-in dual-track states.

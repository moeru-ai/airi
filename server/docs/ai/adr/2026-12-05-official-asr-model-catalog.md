# Official ASR Model Catalog

Status: proposed

## Context

The client hard-coded one official ASR model, `auto`. `POST /api/v1/audio/transcriptions/stream` always resolved the `asr` capability alias `auto` and ignored the client model.

The operator had no way to delist official transcription. When the upstream failed, clients still offered and selected the official provider, and each request failed.

The `asr` capability aliases already hold the curation state. The operator enables or disables them in the admin dashboard.

## Decision

- Add `GET /api/v1/audio/transcriptions/models`. It returns `{ records: [{ id, name }] }`.
  - Each record is an enabled `asr` alias with at least one enabled route, in display order.
  - `id` is the alias id. `name` is the alias display name.
  - An empty list means that the operator delisted official transcription.
- `POST /api/v1/audio/transcriptions/stream` reads the alias from the `model` query. The body is raw audio, so the model cannot travel in the body.
  - A missing `model` resolves `auto`.
  - An empty or longer than 128 characters `model` returns `400 INVALID_ASR_MODEL`.
  - A disabled or unknown alias returns the existing `400` catalog error.
- The client reads the model list from this route.
  - The first record is the default model.
  - An empty list hides the official transcription provider, unconfigures it, and clears a hearing selection that uses it.
  - A failed request keeps the last known state, so a network error cannot hide the provider.
- Authentication defaults decide with the last known list and do not wait for the network. A delisted provider is not selected.
  - After login setup, the client loads the list outside the authentication queue. When the server answers in the same session, the defaults run again.
  - A selected official model that the list no longer holds becomes the server default.

## Scope

- API: one list route, the `model` query on the stream route, and `ProviderCatalogService.listEnabledAliases`.
- Client: the official transcription provider, authentication defaults, and model loading in the hearing store.

## Non-goals

- No change to the alias tables, the admin dashboard, or `LLM_ROUTER_CONFIG`.
- No ASR price per alias.
- No change to the LLM and TTS model lists.

## Module dependency graph

```mermaid
graph LR
  Client[stage-ui official transcription provider] -->|GET models| V1[routes/openai/v1 audioRoutes]
  Client -->|POST stream ?model=| Stream[routes/audio-transcription-stream]
  V1 --> Catalog[ProviderCatalogService]
  Stream --> Catalog
  Catalog --> DB[(capability_aliases, capability_alias_routes)]
  Defaults[stage-ui stores/modules/default] --> Client
  Hearing[stage-ui stores/modules/hearing] --> Client
```

## Affected files

```text
server/apps/api/src/
├── services/domain/provider-catalog/index.ts      listEnabledAliases
├── routes/openai/v1/index.ts                      GET /audio/transcriptions/models
└── routes/audio-transcription-stream/route.ts     model query
packages/stage-ui/src/
├── libs/providers/providers/official/index.ts     catalog and model query
├── stores/modules/default.ts                      skip and clear a delisted provider
├── stores/modules/airi-card.ts                    load the list outside the authentication queue
└── stores/modules/hearing.ts                      availability from the catalog
packages/stage-pages/src/pages/settings/providers/transcription/official-provider-transcription.vue
```

## Sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant P as ProviderCatalogService
  C->>C: login setup with the last known list
  C->>A: GET /api/v1/audio/transcriptions/models (outside the authentication queue)
  A->>P: listEnabledAliases('asr')
  P-->>A: enabled aliases with an enabled route
  A-->>C: { records }
  C->>C: run the defaults again if the session did not change
  alt records is empty
    C->>C: hide and unconfigure official transcription, clear hearing selection
  else records exist
    C->>A: POST /api/v1/audio/transcriptions/stream?model=<alias>
    A->>P: resolveEnabledAlias('asr', alias)
    A-->>C: SSE transcript
  end
```

## Test plan

- API route tests: the list returns enabled aliases, and an empty catalog returns no records.
- Stream route tests: the `model` query selects the alias, and an empty `model` returns `400`.
- Client tests: the provider parses the list and sends the `model` query. Authentication defaults do not request the list, do not select a delisted provider, clear an existing selection, replace a delisted model, and keep the state after a failed request. Login setup finishes before a stalled list request answers.

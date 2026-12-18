# Settings, recipes, tool cards, and files on the account change feed

Status: accepted. The owner approved phase 3 on 2026-12-18, with the keys of web search, Discord, Photon, and image generation synced as provider keys are. On 2026-12-19 the owner approved one kind of setting data for the provider connections and every setting: section 3 and section 5 replace the encrypted provider rows on the feed.

This document is phase 3 of `2026-12-06-account-change-feed.md`, section 8. The client side is `docs/ai/adr/2026-12-06-account-sync.md`.

## Context

Phase 3 makes a new device look like the old one. The client keeps the data in the local profile database of `docs/ai/adr/2026-12-17-local-profiles.md`:

- `settings`: one row for each setting, with its `syncGroup` (`preferences`, `characters`, `providers`, or `none`) and a `secret` mark.
- `recipes` and `tool_cards`: one row for each item.
- `assets_index`, with the bytes in the `blobs` database: backgrounds, backdrop images, stickers, and MMD motions.

The server had two field-sync kinds, character cards and memories. Each one had its own route file, its own key in the change set, its own push wiring, and its own account deletion entry. The two route files were the same code. A third, fourth, and fifth kind in that pattern would copy the same code three more times.

## Decision

### 1. One registry of document kinds

- `documentChangeSetKeys` in `@proj-airi/server-sdk-shared` maps each field-sync category to its key in `SyncChangeSet`. The feed, the push of a committed write, and the change set schema read this map.
- `services/domain/document-stores.ts` builds the store of each category and names its route. The routes, the feed sources, the push wiring, and the account deletion loop over it.
- `routes/field-sync` holds the one route factory. Cards and memories keep their paths, `/api/v1/character-cards` and `/api/v1/character-memories`.
- `schemas/field-sync-tables.ts` declares the two tables of a new kind. Cards and memories keep their tables.

A new kind of document is one entry in the map, one call of `defineFieldSyncTables`, one store with its rules, and one route entry.

### 2. Three new kinds

| Category | Route | Document | Field key | Largest value | Account limit |
| --- | --- | --- | --- | --- | --- |
| `setting` | `/api/v1/settings` | One for each sync group: `preferences`, `characters`, `providers` | `/<namespace>/<key>`, up to four parts | 64 KiB | 3 documents, 2 MiB |
| `recipe` | `/api/v1/recipes` | One for each recipe | Up to four parts | 256 KiB | 500 documents, 16 MiB |
| `tool-card` | `/api/v1/tool-cards` | One for each saved card | Up to four parts | 512 KiB | 500 documents, 32 MiB |

- A setting is one field, so two devices that change two settings both keep their change. Two devices that change one setting get the conflict of field sync.
- A device sends only the groups that its sync switches allow. `characters` holds the settings of each display model.
- The store keeps each value as opaque JSON. The client owns the meaning of keys and values. The server checks the document id, the key shape, and the value size.

### 3. A secret is a sealed field of a setting document

The provider connections and every setting use the `setting` documents. A secret differs only in how the server stores it.

- The client marks a pushed field `secret: true`, for example an API key or a provider connection. The setting store seals the value with the envelope key of the router, `LLM_ROUTER_MASTER_KEY`. The AAD is `account-setting-fields` and `<owner>:<document>:<key>`, so a sealed value cannot move to another account, document, or key.
- The field row keeps the sealed text as its JSON value, with `secret = true`. Every field table has the column. A store without secrets refuses a secret field with 400.
- A sealed field changes only through a push that marks it `secret`, a removal too. A client that does not know that a field is a credential, for example an older one, gets a conflict for it, and the key stays.
- The list route, the feed, the push answer, and a past revision return the open value. Each of them reads only the documents of the account of the request.
- A pushed event of a document that holds a secret field carries only the cursors, so a key never travels over the socket. Each device reads the feed for the content.
- `scripts/rotate-llm-router-master-key` rotates the sealed fields, past revisions included.

The switches of the Discord and Photon bots stay on one device. Two devices that run the same bot reply twice to one message.

### 5. Provider connections are settings

- Each connection is one sealed field of the `providers` document: `/providers/configured/<connection id>`, with `{ id, definitionId, config }` (`ProviderConnectionSchema` in `@proj-airi/server-sdk-shared`). Two devices that change two connections both keep their change.
- The feed has no `provider` category. The migration removes its change rows.
- `user_provider_configs` keeps its rows. Before the first request of an account to the settings routes, the feed, or the provider routes, the setting store moves the live rows of the account into the `providers` document in one transaction and marks each row with `migrated_at`. A connection that the document already has keeps its value. A deleted row moves as a removal row without its key, so the provider routes still list the deletion. A marked row never moves again, so a later deletion stays.
- The routes of older clients, `GET, PUT, DELETE /api/v1/providers`, read and write the same fields. The last write wins, as before. A removed field is a row with `deletedAt` for them.
- A row that neither master key opens, or that the limits of the settings refuse, stays in the table and gets the mark. Each row moves in its own savepoint, so the other rows of the account still move. The log names the row.
- The history of a field document keeps the latest removal row of each key, so the provider routes still list a deleted connection after later writes compact the history.

Rollback: a deploy of the earlier API reads `user_provider_configs` again. It has each connection as it was at the move. A device keeps its connections locally, and the provider routes upload the local changes again.

### 4. Files

Backgrounds, backdrop images, stickers, and MMD motions use one `account_files` directory with a `kind`. It uses the upload sessions and the object store of display models. Bytes never pass through the API.

| Kind | Formats | Largest file (default) |
| --- | --- | --- |
| `background` | PNG, JPEG, WebP, GIF | 20 MiB |
| `backdrop` | PNG, JPEG, WebP, GIF | 20 MiB |
| `sticker` | PNG, JPEG, WebP, GIF | 5 MiB |
| `mmd-motion` | VMD (`application/x-vmd`) | 64 MiB |

- The routes are under `/api/v1/files`: `POST /uploads` reserves quota and signs a write-once upload, `POST /uploads/:uploadId/complete` checks the size, the SHA-256, and the leading bytes of the format, `POST /:id/download` signs a download, `PATCH /:id` renames and sets the metadata, and `DELETE /:id?revision=` deletes.
- A rename and a deletion name the revision that the device read. An older revision gets 409, as display models do.
- The limits are the runtime config entry `ACCOUNT_FILE_LIMITS`: the largest file of each kind and the total of one account (1 GiB by default). An operator changes them without a deploy.
- A file reaches the feed only when its upload completes. The publish, a rename, and a deletion each record a `file` change in their transaction, and the push of the write carries the file under `files`. A device downloads the bytes when it needs them.
- A file has no field history. Two devices that rename one file get a 409 on the later write, and that device reads the feed first.
- A deleted file keeps its row as a deletion marker. Its object stays until an external cleanup removes it after the signed links expire. The account deletion marks every file deleted.
- The feed reads documents and files through one source list. Each source names its category, its change set key, and how it reads items by id.

### 5. File metadata

Added on 2026-12-19. The owner approved it the same day.

A file has a `metadata` field: JSON that only the client reads, as the `metadata` of a chat. Without it, a sticker loses its emotions and its library entry, and a journal or selfie image loses its character and prompt.

- The column is a nullable `jsonb`. The migration adds only this column, so a running API of the previous release still reads and writes the table.
- `POST /uploads` takes `metadata`. `PATCH /:id` takes `metadata` next to `name`. A `PATCH` without `metadata` keeps the stored value, and `null` removes it.
- The API checks only the size: at most 4 KiB as JSON text (`ACCOUNT_FILE_METADATA_MAX_LENGTH`). No server rule reads a key of it.
- The feed and the push return `metadata` on each file. A client parses a file without the field as `metadata: null`.
- A change of the metadata is an update of the file: it moves the revision, and an old revision gets 409, as a rename does.
- The client owns the meaning of the keys. A sticker file is one image version, and its metadata names the library entry and the emotions. A journal or selfie image is a `background` file whose metadata names its type, character, and prompt. A scene background has no metadata.
- A client from before this field reads a journal or selfie file as a scene background. So the `account-sync` flag opens only for releases that carry this field.

## Scope

- The registry, the route factory, the table factory, and the three document kinds with one migration.
- The `account_files` directory, its routes, its feed category, and the `ACCOUNT_FILE_LIMITS` config entry.
- Sealed fields, the move of `user_provider_configs` into the `providers` document, and the provider routes over it (2026-12-19).
- The client `metadata` of a file, with one migration.

## Non-goals

- A change of the conflict rules of field sync.
- Device settings: the `device` database and the `none` sync group stay on the device.
- Display models. They keep their table and their routes. Phase 2 puts them on the feed. They can move into `account_files` as one more kind later.
- The cleanup of objects of deleted files. It follows the cleanup of display model objects.
- The internal admin console. It reads `user_provider_configs`, which stops changing at the move. A change in the private backend reads the `providers` document instead.
- The removal of `user_provider_configs` and of the provider routes. It follows the removal of the `account-sync` flag.

## Module dependency graph

```mermaid
flowchart LR
  Client[stage-ui sync engine] -->|PUT, DELETE, GET| Routes[routes/field-sync]
  Client -->|GET /api/v1/sync/changes| SyncRoute[routes/sync]
  Routes --> Registry[services/domain/document-stores]
  Registry --> Stores[field-sync store of each kind]
  SyncRoute --> Feed[services/domain/sync-feed]
  Feed --> Registry
  Stores -->|recordChanges in the write transaction| Changes[services/domain/account-changes]
  Stores -->|seal and open secret fields| Crypto[utils/envelope-crypto]
  Stores -->|prepare: move old rows| Providers[services/domain/providers]
  OldClient[older client] -->|GET, PUT, DELETE /api/v1/providers| Providers
  Providers -->|push and read fields of providers| Stores
  Stores --> PG[(Postgres)]
  Stores -->|after commit| Push[sync push]
  Push --> Redis[(Redis Pub/Sub)]
  Redis --> Ws[routes/chat-ws]
  Ws -->|sync:changes with the document| Client
  Shared[server-sdk-shared documentChangeSetKeys] --> Feed
  Shared --> Stores
  Client -->|reserve, complete, download, rename, delete| FileRoutes[routes/account-files]
  FileRoutes --> Files[services/domain/account-files]
  Files --> Uploads[upload sessions]
  Uploads --> S3[(Object store)]
  Files -->|recordChanges in the write transaction| Changes
  Files -->|after commit| Push
  Feed --> Files
```

## Affected files

```text
server/
  docs/ai/adr/2026-12-18-account-documents-and-files.md   new
  packages/server-sdk-shared/src/sync.ts                  documentChangeSetKeys, settingDocumentIds, emptyDocumentChanges
  apps/api/
    drizzle/0041_account_documents.sql                    new tables
    drizzle/0042_account_files.sql                        account_files
    drizzle/0044_account_setting_secrets.sql              secret column, migrated_at, no provider change rows
    drizzle/0045_account_file_metadata.sql                the metadata column
    src/
      schemas/
        field-sync-tables.ts                              new: defineFieldSyncTables
        account-documents.ts                              new: settings, recipes, tool cards
        account-files.ts                                  new: the file directory
      services/domain/
        account-documents.ts                              new: the rules of the three kinds
        document-stores.ts                                new: the registry
        account-files.ts                                  new: uploads, downloads, renames, deletions of files
        field-sync/store.ts                               category from the registry, document id in validate, sealed fields, prepare
        providers.ts                                      the move of old rows, the provider routes over the settings
        sync-feed.ts                                      one source list for documents and files
      services/adapters/config-kv/definitions.ts          ACCOUNT_FILE_LIMITS
      routes/
        field-sync/                                       new: the route factory, moved route test
        account-files/                                    new: /api/v1/files
        character-cards/, character-memories/             removed, the factory serves them
      app.ts                                              wiring through the registry
      scripts/rotate-llm-router-master-key/               rotates sealed setting fields
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Device A
  participant API as API
  participant PG as Postgres
  participant R as Redis Pub/Sub
  participant B as Device B
  A->>API: PUT /api/v1/settings/preferences { /general/language: zh-Hans }
  API->>PG: BEGIN, lock account, append the field row, record change seq 2001, COMMIT
  API-->>A: 200, the stored document
  API->>R: publish { fromCursor 2000, cursor 2001, changes.settings: [preferences] }
  R-->>B: sync:changes
  Note over B: B applies the field, and keeps its own change to /chat/send-mode
  Note over B: A new device reads GET /api/v1/sync/changes?since=0 and gets every group that its switches allow
```

A file:

```mermaid
sequenceDiagram
  participant A as Device A
  participant API as API
  participant S3 as Object store
  participant PG as Postgres
  participant B as Device B
  A->>API: POST /api/v1/files/uploads { kind: sticker, sha256, byteSize, metadata: { stickerId, emotions } }
  API->>PG: lock owner, check quota from ACCOUNT_FILE_LIMITS, pending row, upload session
  API-->>A: signed write-once PUT
  A->>S3: PUT bytes
  A->>API: POST /api/v1/files/uploads/:id/complete
  API->>S3: HEAD and leading bytes
  API->>PG: BEGIN, mark ready, record change seq 2002, COMMIT
  API-->>A: the file
  API-->>B: sync:changes { files: [file] }
  B->>API: POST /api/v1/files/:id/download when the stage needs it
  API-->>B: signed GET link
```

A provider connection of an account from before the move:

```mermaid
sequenceDiagram
  participant A as Device A
  participant API as API
  participant PG as Postgres
  participant B as Device B
  A->>API: GET /api/v1/sync/changes?since=0
  API->>PG: BEGIN, lock the rows of user_provider_configs without migrated_at
  API->>PG: lock the providers document, append sealed fields with base revision 0, record a change, set migrated_at, COMMIT
  API-->>B: sync:changes { fromCursor, cursor } without content
  API->>PG: the feed read
  API-->>A: settings: [providers] with the open connections
  B->>API: GET /api/v1/sync/changes?since=<cursor>
```

## Test plan

- The feed returns settings, recipes, and tool cards of one account under their keys, and nothing of another account.
- Two devices that change two settings of one group both keep their change.
- A push event of a setting carries the document under `settings`.
- A push is refused for an unknown setting group, a bad key, a recipe id with a slash, and a value over the limit.
- The account deletion removes the content of every kind and leaves the deletion marks.
- The route factory serves character cards as before (the moved route test).
- A file reaches the feed and a push only after its bytes verify. A pending upload stays hidden.
- A rename and a deletion reach the feed. A rename with an old revision gets 409.
- A kind refuses a format of another kind, a file over its size, and an upload over the account quota.
- An upload whose bytes are not of its format is aborted.
- The account deletion marks every file deleted.
- A secret setting is stored sealed, comes back open from the list, the feed, and a past revision, and its push event carries no content.
- A kind without secrets refuses a secret field.
- The first request of an account moves its live provider rows once, keeps a connection that the document already has, and keeps a later deletion.
- The provider routes write over a change of another device, list a removal as a deletion, and refuse an id that is not a key part.
- An upload stores the metadata, and the feed returns it. A file without metadata reads as `null`.
- An update without `metadata` keeps it, an update with it replaces it, and `null` removes it.
- Metadata over 4 KiB is refused on upload and on update.

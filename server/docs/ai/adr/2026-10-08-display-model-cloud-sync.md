# Private display model cloud sync

Status: proposed

## Problem and current evidence

Imported display models use localforage in `packages/stage-ui/src/stores/display-models.ts`.
Built-in models use stable preset IDs and bundled URLs.
The AIRI card module references a model through `displayModelId`.
That reference does not transfer the model bytes to another device.
The stage model store replaces missing selections with the default model.
Cloud models need separate states for missing bytes and missing records.

The API already provides a private S3 transport and 900-second signed URLs.
It does not provide a display model directory, authorization policy, or upload completion protocol.
The existing `avatar_model` table belongs to hosted characters.
Private display model assets need an independent lifecycle because several cards can reference one model.

## Product context

A file on the device is a working copy that belongs to the device.
The uploaded copy is an asset that belongs to the account.
The owner can share an asset with other users in later work. That step is a separate, explicit action.
An upload never publishes an asset.

This context puts these limits on the design:

- Ready bytes of an uploaded model do not change. A shared asset can refer to them or copy them.
- A model from the market gets new bytes under the same id when the user updates it. So a device keeps the SHA-256 of its copy and downloads again when the account has another one. This rule holds for every model. See `2027-01-01-market-resources-in-the-library.md`.
- A shared asset must not depend on the private record. Deletion of the private record must not break it.
- Sharing needs full package validation, a license check, and content review. This change checks only size, checksum, and file signature.
- A device must not upload the local models of one account into another account without a user decision.

## Proposed decision

Use a private account model directory in Postgres, original model files in S3, and device caches in IndexedDB.
Reuse the existing AWS SDK and object store adapter.
Do not add a general asset framework or replace device storage in this change.

Assume users enable automatic sync for new imports.
Let users select existing local models for upload.
Fetch metadata after login and download bytes when users select a model.
Keep local imports and cached models usable offline.
Confirm this product choice before implementation.

## Scope

- Support imported Live2D ZIP files and VRM files.
- Preserve Live2D archive paths, textures, expressions, motions, and settings.
- Keep preset models bundled and reference their existing IDs.
- Store the thumbnail as an optional separate object. Thumbnail failure does not block model availability. See [Preview image as a model field](#preview-image-as-a-model-field).
- Support rename, local cache removal, cloud deletion, retry, and account switching.
- Preserve existing local model IDs when users upload old imports.
- Reject a same-ID upload with different bytes. Replacement creates a new model ID.
- Store bytes once per account. A second ID with the same bytes refers to the stored object.
- Keep card references as stable model IDs. Never persist signed URLs or object URLs.

Directory import, public sharing, marketplace publication, other model formats, and rendering settings sync are separate work.
Live2D directory support requires a complete archive export first. An OPFS handle is not a portable model package.

## Contracts and ownership

Proposed `display_models` fields:

`id`, `owner_id`, `format`, `name`, `original_filename`, `object_key`, `byte_size`, `sha256`,
`preview_object_key`, `status`, `revision`, `created_at`, `updated_at`, `deleted_at`.

Proposed `display_model_uploads` fields:

`id`, `model_id`, `owner_id`, `request_id`, `object_key`, `expected_size`, `expected_sha256`,
`reserved_bytes`, `expires_at`, `status`.

Use database transactions and unique constraints for quota reservation and idempotency.
Use revision checks for metadata updates. Return conflicts instead of silently replacing newer edits.
Keep local transfer progress separate from server readiness.
Local states include local-only, queued, uploading, synced, cloud-only, downloading, and failed.

Suggested keys:

```text
display-models/{ownerId}/{modelId}/{uploadId}/original.zip
display-models/{ownerId}/{modelId}/{uploadId}/original.vrm
display-models/{ownerId}/{modelId}/{uploadId}/preview.png
```

The server creates keys. Client paths never determine keys.
Every list, upload, complete, download, rename, and delete request requires account ownership.
Private model access does not follow public character visibility.

Proposed endpoints:

| Operation | Endpoint |
| --- | --- |
| List account metadata, with pagination and deletion markers | `GET /api/display-models` |
| Reserve quota and obtain an upload target | `POST /api/display-models/uploads` |
| Verify bytes and publish a ready record | `POST /api/display-models/uploads/:id/complete` |
| Obtain a temporary download URL | `POST /api/display-models/:id/download` |
| Rename with an expected revision | `PATCH /api/display-models/:id` |
| Delete with an expected revision | `DELETE /api/display-models/:id` |

Validate HTTP contracts with Valibot beside their owners.
The API carries metadata. Model bytes go directly between the client and S3.

## Upload integrity and lifecycle

An upload completion request does not prove that valid bytes exist.
Check object size and an S3-validated checksum before publishing readiness.
Client-written hash metadata alone does not prove integrity. Do not treat ETag as SHA-256.
Validate format signatures and bounded archive structure before readiness.
Bound compressed size, expanded size, entry count, and resource paths for Live2D packages.
Check referenced model resources with the existing validation rules.

Signed upload URLs remain usable until expiry. Prevent overwrites of ready bytes.
First verify checksum signing and conditional write support on the actual S3 provider.
Use write-once uploads when the provider supports the required contract.
If it does not, choose a staging-to-final copy design before implementation.
That design requires an explicit copy operation in the transport adapter.
Do not silently accept mutable ready objects.

Delete metadata through a tombstone before object removal.
Persist failed deletion work so another request or an external maintenance job can retry it.
Do not add API background loops or fire-and-forget cleanup.
Delay physical removal until outstanding upload URLs expire.
Use an external maintenance command for expired reservations and orphan objects.
Integrate account deletion with the same durable removal path.

## Client behavior

Persist the local file before queueing upload. A failed local write is an import failure.
Persist upload work by account and model ID. Resume pending work after restart.
Reserve a new session for each upload attempt. The server returns the session of a known request ID as it is, and an expired, aborted, or written session cannot complete again.
Run the upload queue and the directory comparison in the leader window. `packages/stage-ui/src/libs/sync-runner` decides when a run starts, and character cards use the same runner.
Compare the directory with the local copies in each run. A deletion marker removes the copy. A name follows the side that changed it, and the account name wins if both sides changed it.
Capture the authenticated account and an account generation for every transfer.
After account switching, cancel transfers and reject stale completion callbacks.
Keep downloaded private caches scoped to their owner. Local-only imports remain device-owned.

Download to a temporary cache entry, verify size and SHA-256, then publish the local file.
Feed the cached File through the existing Live2D and VRM rendering paths.
Distinguish cloud-only, downloading, offline-unavailable, deleted, and invalid models.
Do not replace a cloud-only selection with the default model during download.

Local cache removal does not delete the cloud model.
Cloud deletion requires explicit selection in the UI.
If cards reference the model, require detachment or reject deletion with the affected card list.
Offline devices receive deletion markers during their next directory reconciliation.

## Module dependencies

```mermaid
flowchart LR
  UI[Model selector and settings] --> Store[Display models store]
  Store --> Sync[Display model sync service]
  Sync --> Local[IndexedDB files and account outbox]
  Sync --> API[Authenticated model routes]
  API --> Domain[Display model domain service]
  Domain --> DB[Postgres directory and uploads]
  Domain --> Adapter[Existing S3 adapter]
  Adapter --> S3[Private bucket]
  Sync --> S3
  Store --> Stage[Existing Live2D and VRM renderers]
```

## Implementation notes

Upload mechanics are generic. The model domain only decides format, quota, and publication.

- `upload_sessions` stores one reservation per `(owner, purpose, requestId)`. The server sets `purpose` and the object key.
- `UploadSessionService` signs a write-once PUT, verifies size, store-validated SHA-256, and file signature, and marks completion.
- The signed PUT carries `x-amz-checksum-sha256` and `If-None-Match: *`. Wrong bytes and second writes fail at the store.
- `TransferQueue` (client) persists tasks per account, retries after restart, and drops results after an account change.
- Defaults until confirmed: 512 MiB per file, 2 GiB per account, sync starts after sign-in, upload of old imports is manual.
- Deletion writes a tombstone. Physical object removal needs the external cleanup command, which is not part of this change.
- A reservation whose bytes the account already stores skips the upload. The new id refers to the ready object of the other id.
- Only a live, ready model of the same account, format, size, and SHA-256 matches. Cross-account matches are a non-goal, because a digest does not prove that the caller has the bytes.
- The quota counts each stored object once.
- Several ids can share one object key. The cleanup command must keep an object while a live model refers to its key.
- Object storage is required. The API does not start without `S3_BUCKET` and `S3_REGION`.
- The local stack uses RustFS. The integration test proves that it rejects wrong bytes (400) and a second write to one key (412).
- Conditional writes and checksum signing are not verified on the production provider. Run the same integration test against it.
- The client keeps models and pending uploads in `localforage` with the existing keys. No local data moves in this change.
- The move to the shared `unstorage` instance is a separate change. In `unstorage` 1.17.5, `getKeys()` of the IndexedDB driver with a `base` returns no keys, so a key scan cannot list models.
- Package-level Live2D validation, card reference checks on delete, and stage-pocket acceptance are follow-up work.

## Affected files

```text
packages/stage-ui/src/
├── stores/display-models.ts                           [extend]
├── stores/settings/stage-model.ts                     [extend]
├── services/display-model-sync.ts                     [new, API client]
├── libs/file-transfer/                                [new, generic transfer and queue]
├── database/repos/display-models.repo.ts              [new, device storage]
└── components/scenarios/dialogs/model-selector/       [extend]
server/apps/api/
├── src/routes/display-models/                         [new]
├── src/services/domain/display-models.ts              [new]
├── src/services/domain/upload-sessions.ts             [new, generic]
├── src/schemas/display-models.ts                      [new]
├── src/schemas/upload-sessions.ts                     [new, generic]
├── src/services/adapters/object-store.ts              [extend if required]
├── src/app.ts                                        [extend]
└── drizzle/                                          [new migration]
packages/i18n/src/locales/{en,zh-Hans}/                 [extend]
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Device A
  participant API as API
  participant DB as Postgres
  participant S3 as Private S3
  participant B as Device B
  A->>A: Import and persist original File
  A->>API: Reserve upload with stable model ID
  API->>DB: Authorize, reserve quota, persist upload
  API-->>A: Signed upload target
  A->>S3: Upload original bytes
  A->>API: Complete upload
  API->>S3: Verify size, checksum, and package
  API->>DB: Publish ready model atomically
  B->>API: Fetch account model directory
  API-->>B: Stable IDs and metadata
  B->>API: Request download for selected model
  API-->>B: Signed download URL
  B->>S3: Download original bytes
  B->>B: Verify, cache, and render
```

## Delivery plan and acceptance

1. Confirm sync policy, supported clients, file limits, quota, and deletion behavior.
2. Verify actual provider CORS, checksums, conditional writes, and large-file transfer behavior in an isolated bucket.
3. Implement account directory, upload reservation, readiness verification, and authorized download.
4. Connect imports to a durable client outbox. Upload existing selected models without changing their IDs.
5. Connect cloud-only selections to verified downloads and existing renderers.
6. Add rename conflicts, deletion markers, account isolation, and durable cleanup.
7. Verify two clean clients using one account with a real Live2D package and a real VRM file.

Acceptance includes renderer output, Live2D textures and motions, restart recovery, offline cached use, and visible transfer errors.
Exercise URL expiry, corrupt bytes, duplicate completion, quota races, referenced deletion, and logout during transfer.
Verify unauthorized model IDs cannot obtain upload or download targets.
Verify production and test buckets remain isolated.

Run changed workspace typechecks and related tests, root `pnpm typecheck`, and `pnpm lint` during implementation.
Run browser and Electron acceptance separately. A web result does not prove Electron behavior.
Use real model sizes to decide whether single PUT is sufficient or multipart upload belongs in the initial scope.

## Preview image as a model field

Decided on 2026-12-19. It keeps the separate preview object of the proposed fields, and adds a ThumbHash.

A device without the model must show its thumbnail in the model list. The thumbnail belongs to the model, not to a
character: a model can have no character or several characters.

- The preview image lives in object storage next to the model, at a key that the server chooses. The database keeps no
  image bytes. `display_models` holds `preview_object_key`, `preview_sha256`, `preview_byte_size`, and
  `preview_thumbnail`, a ThumbHash of a few dozen bytes, as chat attachments do.
- The list and the change feed carry `preview: { sha256, byteSize, thumbnail }`. The object key stays on the server.
- `POST /api/v1/display-models/:id/preview/uploads` signs a write-once upload through the upload sessions.
  `POST /api/v1/display-models/:id/preview/uploads/:uploadId/complete` checks the size, the SHA-256, and the leading
  bytes, then publishes the preview with the ThumbHash. `POST /api/v1/display-models/:id/preview/download` signs a link.
- A model keeps its first preview. Another preview gets 409. The same bytes reserve nothing.
- The runtime config entry `DISPLAY_MODEL_PREVIEW_MAX_BYTES` sets the size limit (256 KiB by default). A larger
  preview gets 413.
- The client scales its generated preview to a card thumbnail and encodes WebP before it uploads it. A device with a
  local copy uploads the preview when the model has none, so models from before this field get one.
- A device shows the ThumbHash at once, and the image through a signed link that it keeps in memory.

Non-goals: a preview that the user picks, and a new preview after a model file changes. A changed file is a new model.

```mermaid
sequenceDiagram
  participant A as Device with the model
  participant API
  participant S3 as Object storage
  participant B as Device without the model
  A->>API: POST /display-models/:id/preview/uploads
  API-->>A: signed write-once target
  A->>S3: PUT preview.webp
  A->>API: POST .../preview/uploads/:uploadId/complete { thumbnail }
  API->>S3: check size, SHA-256, leading bytes
  API-->>B: change feed: preview { sha256, byteSize, thumbnail }
  B->>B: draw the ThumbHash
  B->>API: POST /display-models/:id/preview/download
  B->>S3: GET signed link
```

## Open decisions

- Automatic sync after opt-in versus per-model manual uploads.
- Stage-web and stage-tamagotchi first versus stage-pocket in the same release.
- Maximum file size, account quota, and transfer concurrency.
- Provider-supported immutable upload strategy.
- Retention period for deletion markers and private device caches after logout.

This planning task changes no application code or production configuration.
Provider behavior and deployed bucket configuration remain unverified in this task.

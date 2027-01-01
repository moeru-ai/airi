# Market models, backgrounds, and voices reach the library

Status: accepted. The owner approved the design on 2027-01-01 in `proj-airi/backend` `docs/ai/adr/2027-01-01-market-resources-reach-the-library.md`. This record is the Resource API part of it. It replaces points 3 and 4 of `2027-01-01-market-acquired-cards.md`.

## Context

Character cards from the market already reach the account. Models, backgrounds, and voices reached the consumer, and the consumer acknowledged and dropped them. The owner asked that every kind go through one write path, with no extra implementation and no special ids (2027-01-01: 「为什么要通过 ID 去区分它是否来自于市场呢？」 and 「不应该有额外的多余实现」).

## Decision

1. Each kind goes to the home that the account already has for it:
   - character → a character card (`character_cards`),
   - model → a display model (`display_models`),
   - background → an account file of kind `background` (`account_files`),
   - voice → a new field-sync document kind `voice` (`account_voices`, route `/api/v1/voices`, change set key `voices`).
2. One write flow (`services/domain/market-items.ts`) serves every kind. A kind only gives its home (`MarketItemHome`): how to read and write its rows.
   - Take the account lock. A second delivery of the same event changes nothing.
   - The row of the item is the first live row with that `market_item_id`, in id order.
   - No row: add one with a random id, the same id format as a device import. A deleted row stays deleted, so getting the item again adds a new row.
   - A row with a newer version than the event: a late redelivery, no change.
   - Otherwise write the new version over the row. A `latestVersion` newer than the event stays.
3. The source of a row is never in its id. It is in an indexed `market_item_id` column and in the source:
   - cards and voices: the `/extensions/airi/market` field, from which the store derives `market_item_id`,
   - models and files: the `market_*` columns of `marketDirectoryColumns()`.
   Cards with an id from the old `market-<itemId>` rule keep working. They need no migration.
4. A new version replaces the content. A card is replaced in full. A model, a file, and a voice keep the name that the user gave.
5. The bytes of a market model or background stay on the market. The row is `ready` with no object key. `market_file_url` names the file, and `sha256`, `byte_size`, and the format come from the event. The download route answers the market link in the same shape. The storage quota counts only rows with an object key. The market cover is the preview of a market model, and the preview download answers `market_cover_url`.
6. `market.item_updated` finds the rows of the item page by page through the index, and sets only `latestVersion` on the row of the item in each account. Without `kind`, it looks in every home.
7. The consumer sends an event that the account cannot hold to the dead letters: a model or a background without its file, a file of another type, a voice without a provider. An unknown kind fails the stream schema and goes there too.
8. The event contract grows without a new version. `market.item_acquired` adds optional `title`, `coverUrl`, and `files`. `market.item_updated` adds an optional `kind`. The consumer deploys first and takes both shapes. A new version number would make an older consumer drop the events, because the stream consumer acknowledges an unknown version.
9. On a device, voices are read from the account mirror that the change feed fills. The account is the only copy, because the market is the only source of a voice. A rename or a deletion goes to the voice routes. The voices follow the character sync switch, as cards do.

## Scope

- The stream contract, the sync contract (`market` on models and files, the `voice` kind), one migration, the write flow and its four homes, the download routes, and the quota.
- The device store of voices. The library labels, the update notice on models and backgrounds, the device checksum of downloaded files, and the voice picker come in the interface change.

## Non-goals

- Bringing the model of a market character along with it. The owner has not decided.
- Removing rows when an operator removes an item, and updating by itself.
- A cache limit or prefetch on devices.

## Module dependency graph

```mermaid
graph LR
  Cloud[Cloud acquire and update] -->|cloud-events| Consumer[consumers/index.ts]
  Consumer --> Flow[market-items.ts]
  Flow --> Cards[character card home]
  Flow --> Voices[voice home]
  Flow --> Models[display model home]
  Flow --> Files[account file home]
  Cards & Voices --> DocHome[market-document-home.ts]
  Models & Files --> DirHome[market-directory-home.ts]
  DocHome --> Store[field-sync stores]
  DirHome --> Tables[display_models and account_files]
  Store & Tables --> Feed[change feed and sync push]
  Feed --> Client[stage-ui account sync]
  Client -->|download link| Routes[download routes]
  Routes -->|market link| Client
```

## Affected files

```text
server/
  packages/backend-shared/src/redis-stream/streams/cloud-events.ts
  packages/server-sdk-shared/src/market-source.ts, sync.ts, card-fields.ts, v2.ts
  apps/api/
    drizzle/0046_market_resource_source.sql
    src/app.ts
    src/consumers/index.ts
    src/schemas/market-source.ts, field-sync-tables.ts, account-documents.ts, account-files.ts, character-cards.ts, display-models.ts
    src/services/domain/market-items.ts, market-document-home.ts, market-directory-home.ts
    src/services/domain/character-cards.ts, account-documents.ts, account-files.ts, display-models.ts, document-stores.ts
packages/stage-ui/src/
  libs/account-sync/document-feed.ts, index.ts
  libs/account-voices.ts
  stores/account-voices.ts, account-sync.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant Site as Market website
  participant Cloud
  participant API as Resource API consumer
  participant Device
  Site->>Cloud: acquire(model)
  Cloud->>API: market.item_acquired { kind: model, title, coverUrl, content, files }
  API->>API: account lock, no row of the item, add a ready row with a random id
  API-->>Device: sync push: a cloud-only model
  Device->>API: POST /display-models/:id/download
  API-->>Device: { url: market file, byteSize, sha256 }
  Device->>Cloud: download the file
  Note over Cloud,API: The author publishes version 2
  Cloud->>API: market.item_updated { itemId, kind, version }
  API->>API: set latestVersion on the row of the item in each account
  API-->>Device: sync push: update notice
```

## Deployment

Deploy the API first, then let Cloud send the new fields. Events that the old consumer dropped are sent again from the Cloud acquisitions, with new event ids. That is a production step, and it waits for the owner.

## Test plan

- `market-items.test.ts`: for each kind, the first acquisition, a second delivery, a new row after a deletion, a late older version, and an update notice that changes only `latestVersion`. Random ids, and a card with an old `market-<itemId>` id. The market link from the download routes, and the quota without market rows. Content that the kind cannot hold.
- `consumers/index.test.ts`: both event shapes, a dead letter for content that the account cannot hold, and one for an unknown kind.
- `account-voices.test.ts`: the device reads voices from the mirror.

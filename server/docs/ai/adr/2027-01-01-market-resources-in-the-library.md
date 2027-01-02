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
10. A character comes with the items that it uses. The owner chose a card with a list of the items it uses, not an archive (2027-01-01 21:07 「可以，做」 on the section 「角色带着它用的资源一起走」 of the Cloud ADR). `market.item_acquired` of a character carries an optional `requires`: each item with its `itemId`, `kind`, `version`, `title`, `coverUrl`, `content`, `files`, and the `localId` that the card uses for it. A voice has no `localId`, because the card holds the voice values. In one transaction, under the locks of every kind in one fixed order:
    - An item that the account already has, that is a live row of that `market_item_id`, keeps its row and its version. Its own update notice offers a newer version.
    - Another item gets a new row through the same flow, with the event id of the character.
    - Then the card is written. Each `avatarModels[].displayModelId` and `modules.activeBackgroundId` that equals a `localId` becomes the id of the row in the account. Other places keep their ids, for example a built-in model.
    - One item that does not fit its kind sends the whole event to the dead letters, and nothing is written.
    Two characters that use one model leave one row of the model in the library.
11. A device finds a background under its local id (`bg-…`), and the id of its account file is the base64url of that local id. A new market background gets such an id, and a card names it by the local id. The encoding and the prefix live in `server-sdk-shared` (`account-ids.ts`), so the device and the server share one rule. Backgrounds from the market that got a plain random id before this change cannot reach a device. Only test accounts have them.
12. On a device, one source label and one update action serve every kind. `libs/market-items.ts` reads the source, and `useMarketItemUpdate` shows the notice and gets the item again behind the `market-card-updates` flag. The character list, the model cards, and the scene tiles use them with the same strings.
13. A device records the SHA-256 of each model and background copy that it downloads or uploads. When the account holds another checksum under the same id, the copy is dropped and downloads again. A copy from before the field keeps its bytes.
14. A character picks a voice of the account in its speech settings. The voice writes its provider, model, and voice id into `modules.speech` of the card. Its pitch and rate are not written: the speech runtime reads the profile pitch and rate, not the card's. No market voice has them today.

15. Each version carries the usage terms that its author declared: redistribution, changes (`none`, `personal`, `share`), commercial use, and credit (2027-01-02, proj-airi/backend `docs/ai/adr/2027-01-02-market-usage-terms.md`). `market.item_acquired` adds an optional `terms` to the item and to each entry of `requires`. The row keeps them in its source, as `terms` of `MarketSourceSchema`: in the `/extensions/airi/market` field of cards and voices, and in the `market_terms` column of models and files. An update notice keeps them, because they belong to the version that the row holds. The character detail, the model cards, and the scene tiles show them. A row from before the field has none and shows none.

## Scope

- The stream contract, the sync contract (`market` on models and files, the `voice` kind), one migration, the write flow and its four homes, the download routes, and the quota.
- The device store of voices.
- The interface change: the library labels, the update notice on models and backgrounds, the device checksum of downloaded files, and the voice picker.

## Non-goals

- Removing the items of a character from the library when the user deletes the character. They stay.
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
  packages/server-sdk-shared/src/market-source.ts, sync.ts, card-fields.ts, account-ids.ts, v2.ts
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
  libs/account-sync/file-kind.ts, libs/recipe-sync/recipe-fields.ts (the shared account ids)
  stores/account-voices.ts, account-sync.ts
  stores/background.ts, stores/account-files/backgrounds.ts (the shared background prefix)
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

A character with the items that it uses:

```mermaid
sequenceDiagram
  participant Cloud
  participant API as Resource API consumer
  participant Device
  Cloud->>API: market.item_acquired { kind: character, content, requires: [model X with localId m1, voice Y] }
  API->>API: locks of model, voice, and character, in that order
  API->>API: model X: the account has a live row, keep it. Voice Y: no row, add one
  API->>API: card: displayModelId m1 becomes the row id of model X, then write the card
  API-->>Device: sync push: voice Y and the card
  Device->>Device: the card shows model X from the library
```

## Deployment

Deploy the API first, then let Cloud send the new fields. The stream schema is strict, so an older consumer sends an event with `terms` to the dead letters. Migration `0047_market_usage_terms` adds `market_terms` to `display_models` and `account_files`. Events that the old consumer dropped are sent again from the Cloud acquisitions, with new event ids. That is a production step, and it waits for the owner.

## Test plan

- `market-items.test.ts`: for each kind, the first acquisition, a second delivery, a new row after a deletion, a late older version, and an update notice that changes only `latestVersion`. Random ids, and a card with an old `market-<itemId>` id. The market link from the download routes, and the quota without market rows. Content that the kind cannot hold.
- `market-items.test.ts`, characters with `requires`: every used item reaches the library and the card names its rows, a second character keeps one row at the version that the account has, an item that the user got before, a new row after a deletion, a second delivery, nothing written when one item does not fit, and `requires` on another kind. A new background id decodes to a `bg-` local id.
- `consumers/index.test.ts`: both event shapes, a dead letter for content that the account cannot hold, and one for an unknown kind.
- `account-voices.test.ts`: the device reads voices from the mirror.

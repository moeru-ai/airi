# Market characters reach the account as synced cards

Status: accepted. Points 3 and 4 are replaced by `2027-01-01-market-resources-in-the-library.md`: cards, models, backgrounds, and voices share one write flow, and a new row gets a random id, not `market-<itemId>`.

The owner decided on 2027-01-01 that an item a user gets on the market belongs to the user, and that account sync delivers it. The owner set three rules the same day: an item that its author delists stays usable, an item that an operator removes is not taken back, and a new version only shows a notice.

## Context

Users get characters on the market website. Cloud records each acquisition. Before this decision, each client was to read the acquisitions from Cloud, copy each character into a card, and remember how far it had read. That design kept two records of one fact and a cursor. A new device that read before its first sync could also bring back a card that another device had deleted.

The Resource API already syncs character cards to every device of an account. One server write of a card reaches every device through the change feed.

## Decision

1. Cloud publishes two events on the existing `cloud-events` stream (`2026-12-06-cloud-events-stream.md`):
   - `market.item_acquired`: the user, the item, its kind, the version, and the content of the version. Cloud publishes it in the `acquire` request. A failed publish fails the request, and the client calls `acquire` again. Each call has its own event ID.
   - `market.item_updated`: the item and its new version, when the author publishes one.
2. The Resource API consumer is the only server writer of these cards. A device writes one only from the market default character, see 6. Cloud writes no Resource API table, and clients do not read acquisitions.
3. `market.item_acquired` of a character writes the card of the item. It is the account's live card with that item in `character_cards.market_item_id`, for example the card that a device wrote from the market default character. Without one it is `market-<itemId>`. With several live cards, `market-<itemId>` wins, then the first id:
   - The card gets exactly the content of the version, and `/extensions/airi/market` holds `{ itemId, version }`. The author cannot set this source.
   - Getting the item again writes the same card. It restores a deleted `market-<itemId>` and replaces an edited card, so an update is a new acquisition.
   - The write takes the account lock before it reads, so a card upload on another replica cannot slip in between.
   - A second delivery finds its event ID on any card of the account, whatever its source is now, and changes nothing.
   - A `latestVersion` that is newer than the acquired version stays, so a late event does not hide a notice.
   - `character_cards.market_item_id` holds the item ID, with an index. `market_event_id` holds the event that last wrote the card, so a second delivery changes nothing.
   - An entry with an older version than the card is a late redelivery and changes nothing, because `acquire` always takes the latest version.
4. `market.item_updated` finds the cards of the item through the index, page by page, and sets `latestVersion` in `/extensions/airi/market` on the card of the item in each account, the one that 3 writes. So the update that a notice offers writes the card that shows it. It changes no other part of the card. A deleted card stays deleted. A card that one account cannot take, for example at its storage limit, is skipped, so the other accounts still get the notice.
5. The client shows "From the market" on such a card. When `latestVersion` is newer than `version`, it shows that the author published a new version and offers an update. The update calls Cloud `acquire` again. The notice and the update roll out behind the Cloud flag `market-card-updates`. The source shows without it.
6. A device that starts from the market default character (the `market-character-template` flag) keeps the starter card's own random id and writes the same source. The device never picks a card id of the account before it knows the account: a guessed id can match a card that the account deleted or edited, and the merge then restores, replaces, or copies it. The server finds the card through its source, see 3. So the default character and a later acquisition of it stay one card. A copy that a device makes, a duplicate or a conflict copy, drops the source: it is the user's own character and gets no update notice. The card list shows "From the market" on every card with a source, so a market character is told apart from the bundled one that an offline device copied.
7. The field-sync store derives `market_item_id` from the source field on every accepted write (`deriveColumns`). The column is never a second record: a card that a device wrote gets update notices too.
8. `/extensions/airi/market` is one sync field. A client that does not know the field keeps it as it is.
9. A card that breaks a card rule, or an account at its card limit, sends the event to the dead letter stream. A retry cannot change the result.

## Scope

- The stream contract in `@proj-airi/backend-shared/redis-stream`.
- The card split rules move to `@proj-airi/server-sdk-shared/v2`, so the server writes the same fields as the client.
- The field-sync store gets `changeInTransaction`, a write that no device made.
- The client card detail page.

## Non-goals

- Models, backgrounds, and voices. `2027-01-01-market-resources-in-the-library.md` adds them.
- Removing cards when an operator removes an item. The owner decided against it.
- Updating a card by itself. Every update starts from the user.

## Known limits

- An author update that a replica handles before another replica commits a new acquisition of the older version leaves that card without the notice. The card content is correct, and the market page shows the new version. A fix needs the latest version of each item on the API side. Add it only if users report missed notices.

## Module dependency graph

```mermaid
graph LR
  Cloud[Cloud market acquire and update] -->|cloud-events| Consumer[consumers/index.ts]
  Consumer --> Market[services/domain/market-cards.ts]
  Market --> Store[field-sync store of character cards]
  Market --> Split[server-sdk-shared card-fields]
  Store --> Feed[account change feed and sync push]
  Feed --> Client[stage-ui account sync]
  Client --> Detail[card detail page]
  Detail -->|acquire again| Cloud
```

## Affected files

```text
server/
  packages/backend-shared/src/redis-stream/streams/cloud-events.ts
  packages/server-sdk-shared/src/card-fields.ts
  apps/api/
    drizzle/0045_market_card_source.sql
    src/consumers/index.ts
    src/schemas/character-cards.ts
    src/services/domain/character-cards.ts
    src/services/domain/field-sync/store.ts
    src/services/domain/market-cards.ts
packages/
  stage-ui/src/libs/character-card-sync/card-fields.ts
  stage-ui/src/libs/market-cards.ts
  stage-ui/src/types/airiCard.ts
  stage-pages/src/pages/settings/airi-card/components/card-detail.vue
```

## Sequence

```mermaid
sequenceDiagram
  participant Site as Market website
  participant Cloud
  participant Stream as cloud-events
  participant API as Resource API consumer
  participant Device as Devices of the account
  Site->>Cloud: acquire(item)
  Cloud->>Stream: market.item_acquired
  Cloud-->>Site: acquisition
  Stream->>API: deliver
  API->>API: write card market-<item> in one transaction
  API-->>Device: sync push and change feed
  Note over Cloud,API: The author publishes version 2
  Cloud->>Stream: market.item_updated
  Stream->>API: deliver
  API->>API: set latestVersion on every card of the item
  API-->>Device: sync push
  Device->>Cloud: acquire(item) when the user updates
```

## Deployment

Deploy the consumer first. A consumer without a handler acknowledges the entry and loses it.

## Test plan

- `market-cards.test.ts`: the card and its source, an author-set source, a second delivery, a restore, an update notice on edited and deleted cards, a replace on update, a late acquisition, and every page of the cards of an item.
- `consumers/index.test.ts`: the handlers, other kinds, and a dead letter for a rejected card.
- `card-fields.test.ts`: the client split rules from the shared module.
- Live: get Iru on the market website with a test account, then open the web app with the same account and find Iru with its source.

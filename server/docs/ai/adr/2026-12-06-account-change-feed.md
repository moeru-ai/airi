# Account change feed and batch writes for sync

Status: accepted. The owner approved the design on 2026-12-07. Phase 1 is implemented with this document. Phases 2 to 4 are planned.

Update 2026-12-19: provider connections and secrets moved into the `setting` documents as sealed fields. The feed has no `provider` category any more. See `2026-12-18-account-documents-and-files.md`, sections 3 and 5.

The client side of this design is `docs/ai/adr/2026-12-06-account-sync.md`.

## Context

The owner asked for a root-cause rework of the sync on 2026-12-06. The agreed rules:

1. REST is the only source of truth. Writes and history reads use REST.
2. One account-level cursor gives all changes since a point in one request.
3. Each write uses REST, accepts a batch, and carries client-made ids. A repeated request stores nothing twice.
4. Only work that REST cannot do stays on a socket.
5. Revised on 2026-12-07: a push carries its content and a sequence. A client that sees a gap pulls over REST.

The API has five sync paths today. Each was read on `origin/main` at `726f32d59`.

| Data | Read | Write | Cursor | Other devices learn of a change by |
| --- | --- | --- | --- | --- |
| Chat rows | `GET /api/v1/chats`, the full list | One request for each chat (`POST`, `PATCH`, `DELETE`) | None | The next full list |
| Chat messages | WebSocket `chat:pull`, one chat for each call | WebSocket `chat:send`, one chat for each call | `messages.seq` in one chat | A `newMessages` push that carries the messages |
| Character cards | `GET /api/v1/character-cards`, all documents | One `PUT` for each document, with base revisions | A revision for each document | The next full list |
| Display models | `GET /api/v1/display-models`, the full list | Upload session, `PATCH`, `DELETE` with a revision | A revision for each model | A poll every 10 minutes |
| Providers | `GET /api/v1/providers`, the full list | One `PUT` for each provider, last write wins | None | A poll every 5 minutes |

Facts that follow from the code:

- No REST route reads or writes a chat message. Without a socket, messages do not sync at all.
- After each reconnect, the client calls `chat:pull` for each synced chat. The request count grows with the count of chats.
- `newMessages` carries data. A device that misses the push learns nothing until its next reconnect.
- A deleted chat disappears from `GET /api/v1/chats`. Another device cannot tell a deleted chat from a chat that it never had.
- The server stores no deletion of a single message. A message that one device deletes stays for each other device.
- The reply of a model does not use the chat socket. It is an HTTP stream from `/api/v1/openai`.
- The order of messages on another device is the order of `messages.seq`, which is the order of arrival. `mergeCloudMessagesIntoLocal` sorts by `seq` and appends. The time of a message has no part in it. A message that arrives late, for example an image that uploads after its neighbors, sorts after them.
- `pushMessages` gives an edited message a new `seq`. On a new device, an edited message sorts last.
- A message reaches the server as plain text and images. The thinking text, tool calls, cards, stickers, and citations stay on the device that wrote them.
- A pin, an archive mark, and the mark of an imported chat stay on one device.

Limits that stay: the API runs on many instances, each write is one Postgres transaction, Redis Pub/Sub carries cross-instance messages and is not truth, and `/api/*` has a 1 MB body limit.

## Decision

### 1. One change sequence for each account

Two new tables hold the sequence.

`account_sync_cursors`:

| Column | Meaning |
| --- | --- |
| `owner_id` (primary key) | The account |
| `cursor` (bigint) | The highest sequence number that the account has given out |

`account_changes`:

| Column | Meaning |
| --- | --- |
| `owner_id`, `seq` (primary key) | The account and the sequence number of the change |
| `category` | `chat`, `message`, `character-card`, `character-memory`, `display-model`, `provider`, and each later kind of data |
| `entity_id` | The id of the changed item |
| `parent_id` | The chat id for a message. Empty for the other categories. |

A unique index covers `(owner_id, category, entity_id)`. A write to an item replaces the row of that item with a new `seq`. So the table holds one row for each item, not one row for each write, and it never needs truncation.

A row names an item. It does not hold content. The feed reads the content from the domain tables at request time, so the feed and the domain routes never disagree.

**Sequence numbers.** `recordChanges(tx, ownerId, changes)` runs inside the transaction of the domain write:

1. `UPDATE account_sync_cursors SET cursor = cursor + n ... RETURNING cursor`, with an insert for a new account.
2. Upsert the `account_changes` rows with the new numbers.

The `UPDATE` locks the row of the account until the transaction commits. Two writes of one account then commit in the order of their numbers. A reader never sees number 8 before number 7 exists. A global Postgres sequence does not give this guarantee, because a transaction with a lower number can commit later.

A chat with more than one user member records one change for each member. A chat has at most 50 members, so one write records a bounded count of changes and sends a bounded count of events. A user that joins a chat gets a change row for each message from before. Only that account gets them, and its event carries no content. All accounts of one write are locked in the order of their ids. A user that leaves a chat gets one change for the chat. The feed returns it as a deleted chat with no content, so the devices of that user drop the chat. The service locks the cursor rows in the order of `owner_id`, so two such writes cannot deadlock.

**Rejected: a `change_seq` column on each domain table.** It needs a migration of six tables, and a message in a chat with two users needs two numbers.

**Cost.** Each message adds one narrow row and two index entries. Each sync write takes one more row lock for its account. Writes of one account already run one after another in field sync (`lockAccount`) and in `pushMessages` (a chat row lock).

**Items from before the feed.** The first feed read of an account gives a change row to each chat and message that has none, in one transaction, and marks the account in `account_sync_cursors.backfilled_at`. No migration script reads the message table, and an account that never uses the feed costs nothing.

During a rolling deployment, an instance from before this change can store a message without a change row. The read of an account that was marked before that write does not return the message until its next change. The client flag opens the feed only after the deployment, so no account is marked during it.

### 2. One route reads the changes

`GET /api/v1/sync/changes?since=<cursor>&limit=<n>&categories=<list>`

```json
{
  "cursor": 1042,
  "hasMore": false,
  "changes": {
    "chats": [{ "id": "…", "title": "…", "members": [], "createdAt": "…", "updatedAt": "…", "deletedAt": null }],
    "messages": [{ "id": "…", "chatId": "…", "seq": 12, "role": "user", "content": "…", "attachments": [], "createdAt": 0, "updatedAt": 0, "deletedAt": null }],
    "characterCards": [{ "id": "…", "revision": 7, "deletedAt": null, "fields": [] }],
    "characterMemories": [],
    "displayModels": [],
    "providers": []
  }
}
```

- `since` is the cursor of the last response. `0` reads everything, which is the first sync of a device.
- The route reads `account_changes` rows after `since` in `seq` order, up to `limit` (default 500, at most 1000). Then it reads the items of each category with one query for each category.
- `cursor` is the `seq` of the last row in the response. With `hasMore`, the client calls again with that cursor.
- `categories` leaves out data that the device does not sync, for example when the `characters` switch is off.
- A deleted item is in the response with `deletedAt`. A row whose item no longer exists gives `{ "id": "…", "deletedAt": "…" }` with the time of the change row.
- A chat has the fields of the chat routes, and `pinnedAt`, `archivedAt`, `metadata`, and `deletedAt`. A message has the fields of `chat:pull-messages`, and `extra` and `deletedAt`. A cursor is a JSON number. It stays far under 2^53.
- The route stops adding items when the response reaches about 1 MB, and reports `hasMore`.
- A page carries the chat of each message that it returns, once, before the message. A rename gives the chat row a higher number than its older messages, so without this a new device gets messages pages before their chat and cannot store them.

The full-list routes stay. They are the repair path, and old clients use them.

**Reset.** A cursor that is higher than the cursor of the account is not from this account, for example after the account lost its change rows. The route answers `409` with the code `SYNC_RESET_REQUIRED` in its details. The device then reads from `0` and drops each local synced item that the read does not return. A later purge of soft-deleted items uses the same answer for a cursor that is older than the purge.

### 3. Each write is a batch REST call with client-made ids

| Route | Body | Repeated request |
| --- | --- | --- |
| `POST /api/v1/chats/batch` | Chats to create, rename, or delete. Messages to add, edit, or delete, for many chats. | Compared by id. An equal item is not written again. |
| History from another app | The same `POST /api/v1/chats/batch`. No route of its own. | The same |
| `POST /api/v1/character-cards/batch` | Field pushes and deletions for many documents | A field with an old base revision and an equal value counts as accepted |
| `POST /api/v1/character-memories/batch` | The same shape as cards | The same |
| `PUT /api/v1/providers` | A list of provider configs and deletions | Last write wins, as today |
| Display models | No change. Each file needs its own upload session. | A session id |

Rules for each batch route:

- One request is one transaction, except field sync, where each document is its own transaction and has its own result. One refused card must not block the others.
- The response gives a result for each item, in request order, and the account cursor after the write.
- The limits: a 1 MB body, and a fixed highest count for each route. The chat route takes at most 50 chats and 5000 messages.

`POST /api/v1/chats/batch` covers what `chat:send` does today, and what it cannot do:

- **Attachments.** A message carries `mediaIds` of ready attachments that the user owns, with the same check as `pushMessages`. The batch route takes 16 for one message. `chat:send-messages` keeps its limit of four. A message with an image travels in the same request as its neighbors.
- **Message deletion.** `{ "id": "…", "deleted": true }` sets `messages.deleted_at` and records a change. The content of a deleted message is not returned.
- **Chat marks.** A chat carries `pinnedAt` and `archivedAt`. They are new columns that accept `null`.
- **Chat times.** A new chat carries `createdAt` and `updatedAt`, with the rule of section 3a for a time in the future.
- **Client metadata.** A chat carries `metadata`, a JSON object of at most 4 KB. The server stores it and returns it. No server code reads a key of it. The client keeps there what only the client needs, for example the source and the batch of an import.
- **Full message content.** A message carries `extra`, a JSON object of at most 64 KB. The client stores there what plain text cannot hold: the thinking text, tool calls and their results, cards, sticker ids, and citations. The server validates the size and does not read the content. `content` stays the plain text, for search and for old clients.

A single live message uses the same route with one item.

### 3a. The order of messages

The order of a chat is defined by two values, and no longer by arrival alone:

- `sentAt`: the time at which the user or the model wrote the message, from the client. A time after the server time becomes the server time. A message without it takes the server time. It is stored in `messages.created_at`.
- `seq`: given once, when the server first stores the message. An edit or a deletion keeps the `seq`. The feed reports the edit, so `seq` no longer has to move.

Each client sorts the messages of a chat by `(sentAt, seq)`. A message that arrives late then takes the place of its time. Messages of one batch keep the order of the request when their times are equal, because their `seq` values follow the request.

The reply and its question come from one device and one clock, so a wrong clock moves both together. Two devices that write in one chat within their clock difference can swap neighbors. That case is accepted.

### 3b. An imported chat is a chat

The owner decided on 2026-12-06: the server does not need to know that a chat is imported. An imported chat syncs as each other chat, and the user can go on in it.

- No route, no column, and no rule of the server is for imports. The mark of an import is a key in `metadata`.
- An import was different in one point only: it kept the times of the request. The batch route now takes the times of each chat and each message, so the difference is gone.
- airi#3721 wrote `POST /api/v1/chats/batch` as a general batch write with `mediaIds`, and no rule for an imported chat. The owner closed it on 2026-12-07 so that phase 1 contains it. Phase 1 takes its route, its schema, its attachment check, and its tests, and adds `replyToMessageId`, `metadata`, the order of section 3a, message deletion, chat marks, `extra`, and change records.
- A chat that is larger than one request is sent in several requests. Each one adds the messages whose ids are new.

### 4. The socket pushes each change with its content

The owner decided on 2026-12-07 that a push carries its content, as an instant messenger does. This replaces the earlier rule of a signal without data. The socket is still not the truth: a client can lose any push and repair itself over REST.

After the transaction commits, the write publishes one event on the Redis channel of each affected user. Each instance forwards it to the sockets of that user as `sync:changes`:

```json
{
  "fromCursor": 1041,
  "cursor": 1042,
  "changes": { "messages": [{ "id": "…", "chatId": "…", "seq": 12, "content": "…" }] }
}
```

- `changes` has the shape of the feed response of section 2. The write builds it from the rows that it stored, so a push and a pull give the same item.
- `fromCursor` is the cursor of the account before this write. `cursor` is the cursor after it. The lock of section 1 makes the ranges of two writes follow each other without overlap.
- **Gap rule.** A client applies the event when `fromCursor` is not higher than its own cursor, and then moves its cursor to `cursor`. With a higher `fromCursor` the client missed an event. It then calls the feed with its own cursor and ignores the content of the event.
- A client also calls the feed at each start, after each reconnect, and on a timer without a socket. A client that never opens a socket gets the same data, later.
- An item can arrive by a push and by a pull. Each item has an id, and applying it twice changes nothing.
- The publish runs after the commit and can fail without an effect on the write. This differs from the Redis Streams rule in `2026-10-18-account-events-stream.md`, which is for events that must not be lost. A lost push is repaired by the gap rule and by the poll.
- The event uses the existing connection at `/ws/v2/chat` and its authentication.

Two cases push the range without the content, as `{ "fromCursor", "cursor" }` with no `changes`. The client then calls the feed.

- **A large write.** An event of more than 64 KB, for example the upload of an imported history. Redis Pub/Sub and each socket then carry a small event.
- **Secrets.** A change of a provider config. Its content has API keys, and a decrypted key does not travel through Redis.

`chat:new-messages` stays as it is for released clients, see section 6. A client of this design invokes `sync:subscribe` after each `chat:authenticate`. Its socket then gets `sync:changes` and no `chat:new-messages`, so no message arrives twice on one socket.

The events travel between instances on their own Pub/Sub channel for each user. An instance from before this change does not subscribe to it, and reads no message that it cannot parse.

### 5. What stays on a socket or a stream

| Work | Transport | Why REST cannot do it |
| --- | --- | --- |
| The reply of a model | HTTP stream from `/api/v1/openai` (already so) | The text arrives in parts |
| Speech synthesis | WebSocket `/api/v1/audio/speech/ws` | Audio arrives in parts while the text still grows |
| Speech recognition | HTTP stream in, events out (`audio-transcription-stream`) | Audio is sent while the user speaks |
| Realtime calls | LiveKit and the relay of airi#3488 | Media and call control |
| `sync:changes` | WebSocket `/ws/v2/chat` | The server starts the message. Each item of it is also readable over REST. |

`sync:changes` is the only row with sync data, and it is a copy of what the feed returns.

### 6. The old chat socket calls stay for released clients

Released desktop and phone apps call `chat:send`, `chat:pull`, and listen for `newMessages`.

- `chat:send` and `chat:pull` stay and call the same service. `chat:pull-messages` leaves out a deleted message, because its reply has no mark for a deletion. `pushMessages` records changes, so a new client sees the messages of an old client.
- A write through `POST /api/v1/chats/batch` also publishes `newMessages` for old clients.
- This is a compatibility path with an end. Removal condition: the share of sync requests from clients before the first REST release is under 1 % for two weeks. `/ws/chat` (version one) goes at the same time.

### 7. A character is deleted and restored as one whole

The owner decided on 2026-12-06 that deleting a character deletes its chats and its memory, and that a restore brings them back.

- `DELETE /api/v1/character-cards/:id` also removes the memory document of the card, and soft-deletes the chats whose character member is the card. It marks those chats with `deleted_with_card_id`. All of it is one transaction.
- `POST /api/v1/character-cards/:id/restore` restores the card and the memory document from the snapshot before the deletion, and clears `deleted_at` of the chats that carry the mark.
- Each step records changes, so other devices get the deletion and the restore from the feed.

The earlier draft let the client call a chat restore route after the card restore. A client can stop between the two calls. One transaction on the server cannot.

### 8. Other kinds of data use the same three parts

The owner asked on 2026-12-06 that each client resource that can sync does sync. `docs/ai/adr/2026-12-06-account-sync.md` lists the resources. On the server, each one takes an existing shape and records changes:

| Shape | Used for | Server work |
| --- | --- | --- |
| Field-sync documents (`createFieldSyncStore`) | Memory, recipes, preferences, settings of a display model, saved tool cards | Two tables and a route file for each kind, as for cards |
| A private file with a directory row, as display models | Backgrounds, stickers, backdrop images, MMD motion files | One generic `account_files` directory with a `kind`, on the upload sessions that exist. Display models keep their table. |
| An encrypted row, as providers | The keys of web search, Discord, Photon, and image generation | The provider table and its envelope encryption, with a `kind` |

### 9. Sync metrics

The API counts the sync for the Grafana dashboard `AIRI Account Sync` (`proj-airi/airi-deploy`). `services/domain/sync-observability.ts` lists each sync route once, with its kind and direction.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `airi.sync.requests` | kind, direction, app surface, outcome, `error.type` | One per sync request. A 409 is `conflict`, another 4xx is `refused`, a 5xx is `failed`. `error.type` is the HTTP status. |
| `airi.sync.duration` | kind, direction, app surface, outcome | Server time in seconds. |
| `airi.sync.feed.lag` | app surface, read start | Changes of the account after the cursor of a feed read. This is how far a device is behind. |
| `airi.sync.feed.items` | app surface, change set | Items that feed pages returned. |

- A conflict (409) is not a success. Whether the device recovers on its own depends on the route:

| Kind | What a 409 means | Recovers on its own |
| --- | --- | --- |
| `feed` | `SYNC_RESET_REQUIRED`: the cursor is not from this account. | Yes. The engine reads from 0 in the same run. |
| `chat` | The chat is deleted in the account, or a message id belongs to another chat. | No. The session keeps its mark and is not sent again until it changes on the device. |
| documents | A deletion named an old revision. A field conflict of a write comes in a 200 answer and is not counted here. | Yes. The next round reads the document and merges. |
| `display-model`, `file` | On `complete`: the bytes have not reached storage. On reserve, rename, or delete: a final refusal. | On `complete`, the device tries again. Otherwise no. |

- Blind spots. The metrics see only REST requests that reach the API:
  - The device backlog that waits to be sent, and a refused chat that the device does not send again. A refused chat shows as one 409 and then nothing.
  - Chat writes over the WebSocket of released clients.
  - Requests that fail before the API: offline, timeouts, proxy errors.
  - Field conflicts inside a 200 answer of a document write.
- The app surface comes from the `x-airi-app-surface` header (`web`, `desktop`, or `mobile`). `authedFetch` sends it to the API. A missing or unknown value is `unknown`, so a client cannot add a label value.
- No label holds a user, chat, item, or route parameter id, and no metric holds content.
- The device backlog that waits to be sent stays on the device. The metrics see it only as the push requests that follow.

## Scope

Phase 1, chats:

- The two tables, `recordChanges`, the feed route, the `sync:changes` event with content.
- `POST /api/v1/chats/batch` with attachments, message deletion, chat marks, chat times, `metadata`, `extra`, and the order of section 3a.
- Change records in `chat:send` and in the chat routes that exist.

Phase 2, first part, built with phase 1 on 2026-12-18: card and memory pushes and deletions record changes, the feed returns `characterCards` and `characterMemories` documents, and a committed write is pushed with its document. Documents from before the feed get their change rows at the first feed read of each category. No migration: the category column is text.

Phase 2, a character as a whole:

- Memory tables and routes on field sync, with the `date` of an entry.
- The cascade of section 7.
- Change records and batch routes for cards, display models, and providers.

Phase 3, the other resources: the kinds of section 8.

Phase 4: removal of `chat:send`, `chat:pull`, `newMessages`, and `/ws/chat`.

## Non-goals

- Removal of the full-list routes.
- A purge job for soft-deleted chats. The API has no background loops, and such a job needs its own ADR. Until then no reset happens for chats.
- Chats that several accounts share. The tables allow them, and the design does not block them, but no client creates them.
- A change of how replies, speech, or calls stream.
- Voiceprints. They are biometric data and stay on the device.

## Module dependency graph

```mermaid
flowchart LR
  Client[stage-ui sync engine] -->|GET /api/v1/sync/changes| SyncRoute[routes/sync]
  Client -->|batch writes| DomainRoutes[routes/chats, character-cards, character-memories, providers, display-models]
  SyncRoute --> Feed[services/domain/sync-feed]
  Feed --> Changes[services/domain/account-changes]
  Feed --> Domains[chats, character-cards, character-memories, display-models, providers services]
  DomainRoutes --> Domains
  Domains -->|recordChanges in the write transaction| Changes
  Changes --> PG[(Postgres)]
  Domains --> PG
  DomainRoutes -->|after commit| Push[services/adapters/sync-push]
  Push --> Redis[(Redis Pub/Sub)]
  Redis --> Ws[routes/chat-ws]
  Ws -->|sync:changes with content| Client
```

## Affected files

```text
server/
  docs/ai/adr/
    2026-12-06-account-change-feed.md
  apps/api/src/
    schemas/
      account-changes.ts            new
      character-memories.ts         new
      chats.ts                      deleted_with_card_id, pinned_at, archived_at, metadata, messages.extra
    services/domain/
      account-changes.ts            new: recordChanges, readChanges
      sync-feed.ts                  new: reads the items of a page of changes
      chats.ts                      batch write, message deletion, change records
      field-sync/store.ts           change records, batch push
      character-cards.ts            cascade delete and restore
      character-memories.ts         new
      display-models.ts             change records
      providers.ts                  change records, list write
    services/adapters/
      sync-push.ts                  new: publish the stored items after commit
    routes/
      sync/                         new: GET /changes
      chats/                        POST /batch
      character-cards/              POST /batch, POST /:id/restore
      character-memories/           new
      providers/                    PUT /
      chat-ws/                      sync:changes event
    app.ts                          wiring
packages/server-sdk-shared/         sync:changes event, feed and batch schemas
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Device A
  participant API as API instance 1
  participant PG as Postgres
  participant R as Redis Pub/Sub
  participant API2 as API instance 2
  participant B as Device B
  A->>API: POST /api/v1/chats/batch (message m1, client id)
  API->>PG: BEGIN, insert m1, lock cursor row, record change seq 1042, COMMIT
  API-->>A: 200, results, cursor 1042
  API->>R: publish { userId, fromCursor 1041, cursor 1042, changes: [m1] }
  R-->>API2: message
  API2-->>B: sync:changes { fromCursor 1041, cursor 1042, messages: [m1] }
  Note over B: B has cursor 1041, applies m1, and moves to 1042
  Note over B: With cursor 1039, B calls GET /api/v1/sync/changes?since=1039
  Note over B: Without a socket, B sends the same GET on a timer
  A->>API: the same POST again after a lost response
  API->>PG: m1 exists and is equal, nothing written
  API-->>A: 200, the same result
```

## Rollout

Each phase is one server pull request. The owner merges and deploys it. The client pull request of the same phase follows it.

| Phase | Server pull request | Size | Risk |
| --- | --- | --- | --- |
| 1 | Change feed, push with content, chat batch write, order, marks, `extra`. One migration with two new tables and four new columns that accept `null`. | Large | Medium. It is the new main write path of chats. Each chat write takes one more lock. |
| 2 | Memory, the cascade, and the feed for cards, models, and providers. One migration. | Large | Medium. A deletion now reaches more data. |

Update 2026-12-19: phase 2 is done. Display models and providers are on the feed as `display-model` and `provider`, with no migration. Each write records its change in its transaction, and the first feed read gives each older item its row. A model push carries the model. A provider push carries only the cursors, so a key never travels through Redis or a socket, and only the feed of its own account returns the key. The server has no cascade: a deleted card goes to the recycle bin of each device, and its chats stay (see `docs/ai/adr/2026-12-06-account-sync.md`, section 5).
| 3 | Documents, files, and encrypted rows for the other resources. One migration. | Medium | Low. New data only. |
| 4 | Removal of the old socket calls | Small | Depends on the share of old clients |

Phase 1 contains the batch route that airi#3721 wrote. That pull request is closed.

## Test plan

- `recordChanges`: two parallel writes of one account give numbers in commit order. A second write to one item replaces its row.
- Feed: pages, the category filter, deleted items, the size stop, the reset answer, and that one account never reads another account's rows.
- Feed: a page carries the chat of its messages after a rename moved the chat row behind them.
- Order: an edit keeps the `seq`, and a late message with an earlier `sentAt` sorts before its reply on a second device.
- Batch chat route: a repeated request writes nothing, an attachment of another user is refused, a deleted message returns no content, a client time in the future becomes the server time.
- Field sync batch: one refused document does not stop the others. A repeated push is accepted.
- Cascade: a card deletion marks only the chats of that card, and a restore clears only marked chats.
- Old socket calls: a `chat:send` message is in the feed, and a batch write reaches an old client as `newMessages`.
- Two instances with local Redis: a write on one instance gives `sync:changes` with the item on a socket of the other. A client that misses one event detects the gap at the next event and reads the feed. A write over 64 KB and a provider change push no content.

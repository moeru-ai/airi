# Batch write of chats with their own times

Status: proposed

## Context

A client imports the chat history of another AI app (`docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`). Until now, the imported chats stay on one device. The owner asked for them to sync like each other chat.

The chat sync that exists cannot carry such a history:

- `POST /api/v1/chats` creates one chat for each request, and it stamps `created_at` and `updated_at` with the server time.
- `chat:send` on the WebSocket takes the messages of one chat for each call. `pushMessages` stamps each message with the server time.
- The client has no field for a time in either call.

An import of some hundred chats then needs some hundred requests and as many WebSocket calls. On a second device, each chat and each message shows the time of the upload.

Facts that limit the design:

- `/api/*` has a body limit of 1 MB.
- The API runs on many instances. Each write is one Postgres transaction.
- A chat id is client-made text of at most 30 characters. The client uses the local session id.
- `messages.seq` orders the messages of a chat. A reader pulls the messages after a `seq`.

## Decision

### One route writes many chats with their messages

The route is a general batch write. It has no rule for an imported chat, and the server does not know that a chat is imported. The import is its first caller.

`POST /api/v1/chats/batch` takes a list of chats. Each chat has its id, its title, its times, its character, and its messages. Each message has its id, its role, its text, its time, and optionally the ids of its attachments (`mediaIds`).

```json
{
  "chats": [
    {
      "id": "V1StGXR8_Z5jdHi6B-myT",
      "title": "Three days in Kyoto",
      "createdAt": "2026-10-01T09:00:00.000Z",
      "updatedAt": "2026-10-01T09:10:00.000Z",
      "characterId": "character-1",
      "messages": [
        { "id": "m1", "role": "user", "content": "Plan three days in Kyoto.", "createdAt": "2026-10-01T09:00:00.000Z" }
      ]
    }
  ]
}
```

The response is `200` with `{ "records": [{ "id": "…", "maxSeq": 1 }] }`, one record for each chat of the request, in the order of the request.

- The route writes the whole request in one transaction.
- A new chat has the type `bot`, the user as a member, and the character as a member when the request names one.
- The chat and its messages keep the times of the request. A time after the server time becomes the server time.
- The messages of a chat get `seq` values in the order of the request, after the highest `seq` of the chat.

### Limits

- A request holds 1 to 50 chats, and at most 5000 messages in total.
- The body limit of 1 MB stays. The client splits an import into requests by size.
- A role is `user` or `assistant`, as in `pushMessages`.

### A second request for the same chat adds messages

A chat can be larger than one request. The client then sends the chat again with its next messages.

- If the chat exists and the user is a member, the route adds only the messages whose ids are new. It does not change the chat row.
- So a retry of a request that reached the database is safe. It writes nothing and returns the same `maxSeq`.
- If the chat exists and the user is not a member, the route answers `403`.
- If the chat is deleted, or a message id belongs to another chat, the route answers `409`.

### No live broadcast

The route does not publish the imported messages to other connected devices. Another device gets the chats with `GET /api/v1/chats` at its next reconcile, and the messages when the user opens a chat.

## Scope

- The route, its schema, and `batchWriteChats` in the chat service.
- The client calls the route in `packages/stage-ui`. `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md` describes that side.

### A message can carry attachments

- A message takes `mediaIds` with the same schema as `chat:send`: at most four ids, each one time.
- The client uploads each image through `POST /api/v1/attachments` first. The request holds only the ids.
- The service checks all ids of the request before the first write. Each id must be a ready attachment of the user, as in `pushMessages`. Otherwise the request fails with `400`, and nothing is stored.
- So a message with an image keeps its place among the messages of its chat. It does not arrive later through another path.

## Non-goals

- A mark on the server for an imported chat.
- A change of `POST /api/v1/chats` or of `chat:send`.
- A quota for imported history.

## Module dependency graph

```mermaid
flowchart LR
  Client[stage-ui chat sync] -->|POST /api/v1/chats/batch| Route[routes/chats]
  Route -->|BatchWriteChatsSchema| Schema[routes/chats/schema]
  Route -->|batchWriteChats| Service[services/domain/chats]
  Service -->|one transaction| DB[(chats, chat_members, messages)]
```

## Affected files

```text
server/apps/api/src/
├── routes/chats/
│   ├── index.ts          # POST /batch
│   └── schema.ts         # BatchWriteChatsSchema
└── services/domain/
    ├── chats.ts          # batchWriteChats
    └── chats.test.ts     # batchWriteChats cases
packages/stage-ui/src/
├── libs/chat-sync/cloud-mapper.ts     # batchWriteChats, request split by size
└── stores/chat/session-store.ts       # upload of imported sessions, retry at reconcile
```

## Sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant R as routes/chats
  participant S as chat service
  participant D as Postgres
  C->>R: POST /api/v1/chats/batch (chats 1..50)
  R->>R: authGuard, BatchWriteChatsSchema
  R->>S: batchWriteChats(userId, chats)
  S->>D: BEGIN
  loop each chat
    S->>D: SELECT chat FOR UPDATE
    alt chat is new
      S->>D: INSERT chat, members
    else chat exists
      S->>D: check membership
    end
    S->>D: SELECT max(seq), existing message ids
    S->>D: INSERT new messages with seq and times
  end
  S->>D: COMMIT
  S-->>R: records (id, maxSeq)
  R-->>C: 200 { records }
  C->>C: mark sessions as synced (cloudChatId, cloudMaxSeq)
```

## Test plan

- A request creates chats with the given times, the members, and messages in order with `seq` from 1.
- A time after the server time becomes the server time.
- The same request a second time writes nothing and returns the same `maxSeq`.
- A second request for a chat adds only new messages, with the next `seq` values.
- A chat of another user answers `403`. A deleted chat and a message id of another chat answer `409`.
- A later `pullMessages` returns the imported messages with their times.

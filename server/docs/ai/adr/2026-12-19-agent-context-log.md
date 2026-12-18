# The chat context log and the message read model

Status: proposed. The client side and the owner decisions are in `docs/ai/adr/2026-12-19-agent-context-sync.md`.

This document changes the chat part of `2026-12-06-account-change-feed.md`, sections 3 and 3a. The feed, its cursor, and the push with content stay.

## Context

- The server stores a chat as `chats`, `chat_members`, and `messages` (`src/schemas/chats.ts`). A message has `content`, `media_ids`, `sender_id`, `seq`, `reply_message_id`, and `extra`.
- `extra` is a JSON object of at most 64 KB (`MESSAGE_EXTRA_MAX_LENGTH` in `@proj-airi/server-sdk-shared`). The server does not read it. The client fills it with the UI copy of a reply and drops the tool results when the copy is too large.
- Clients write messages through `POST /api/v1/chats/batch` and the released socket call `chat:send`. Both go to `services/domain/chats.ts`.
- `chat_members` already has a `character_id`, and `messages` already has a `sender_id`. Nothing records who triggered a message.
- Blobs of the account use `account_files` with a `kind`, upload sessions, and the object store (`2026-12-18-account-documents-and-files.md`).

## Decision

### 1. Tables

`agent_context_entries`: the log of each chat.

| Column | Content |
| --- | --- |
| `id` | Client id. A converted message keeps the message id. |
| `chat_id` | The chat |
| `seq` | Given by the server when the entry is first stored. One counter for each chat, shared with `messages.seq`. |
| `kind` | `input`, `turn`, `compact`, `revise`, `retract`, `system` |
| `format` | `airi-context/1` |
| `author_type`, `author_id` | `user`, `character`, or `system`, with its id |
| `trigger_type`, `trigger_id` | `user`, `schedule`, `recipe`, `notice`, or `character`, with its id |
| `visibility` | `public`, or `private` with `private_character_id` |
| `target_entry_id` | The entry that a `revise`, a `retract`, or a `compact` refers to |
| `payload` | JSONB. The server validates its envelope and its size, and reads only the public part for the projection. |
| `blob_ids` | The `account_files` ids that the payload refers to |
| `sent_at` | The client time of the entry, with the rule of the feed document, section 3a |
| `created_at`, `redacted_at` | Server times. A retract sets `redacted_at` on its target and empties its payload. |

Indexes: `(chat_id, seq)`, and `(chat_id, private_character_id, seq)` for the view of one character.

`messages` gains `context_entry_id` and `trigger_type`, `trigger_id`. It stays the read model of section 3.

`account_files` gains the kind `agent-context`. Its blobs are counted in the account storage that the admin dashboard shows.

### 2. Routes

| Route | Use |
| --- | --- |
| `POST /api/v1/chats/:id/context` | Append entries in one request. Compared by id: an equal entry is not written again. At most 200 entries and the 1 MB body limit. |
| `GET /api/v1/chats/:id/context?since=<seq>&view=<characterId>` | Read entries in order. `view` adds the private entries of one character. Paginated with `{ records, hasMore }`. |
| `POST /api/v1/chats/batch` | Keeps its shape for released clients. Each message becomes an entry through the conversion of section 4. |
| Upload sessions of `account_files` | Blobs of kind `agent-context` |

The account feed gets the category `context-entry`. A pushed event carries the entry when it is under 64 KB, and only its id and `seq` otherwise, as the feed already does for large writes. A private entry goes only to the devices of the owner of the chat.

Limits are one config entry, `AGENT_CONTEXT_LIMITS`, read at runtime: the largest entry (32 KB), the largest inline tool output segment (8 KB), the largest request, and the account blob quota. A change needs no deploy.

### 3. The message read model

The projection is one function in `@proj-airi/server-sdk-shared`: public entries in, messages out. The client uses the same function.

- An append writes the entries and the projected `messages` rows in one transaction, with one `seq`.
- A `revise` updates the projected row. A `retract` soft-deletes it.
- Server search, chat previews, the admin dashboard, and bots read `messages`. No reader parses `payload`.
- A bug in the projection is fixed by a new version of the function and a rebuild of the read model of the affected chats. The log is the truth, so the rebuild loses nothing.

### 4. Conversion of existing messages

- At the first context read of an account, the server converts each message without `context_entry_id` into entries, in one transaction for each chat, and marks the account. This follows the lazy backfill of the feed.
- A user message becomes an `input`. An assistant message becomes a `turn` from its `content` and `extra`: the slices, the tool results, the thinking text, and the citations. A tool result over the inline limit moves to a blob.
- A message of a released client that arrives after the backfill is converted at write time by the same function.
- `extra` stays readable until phase 4 of the client document, then the column goes.

### Module dependency graph

```mermaid
flowchart TB
  R1["routes/chats/context"] --> S1["services/domain/agent-context.ts"]
  R2["routes/chats (batch)"] --> S2["services/domain/chats.ts"]
  S2 --> CV["context conversion"]
  CV --> S1
  S1 --> P["server-sdk-shared: projectMessages"]
  S1 --> DB[("agent_context_entries, messages")]
  S1 --> F["services/domain/sync-feed.ts"]
  S1 --> AF["services/domain/account-files.ts"]
  AF --> OBJ[("object store")]
  F --> PUB["Redis Pub/Sub sync:changes"]
  CFG["config: AGENT_CONTEXT_LIMITS"] --> S1
```

### Affected files

```text
server/
├── apps/api/
│   ├── drizzle/00xx_agent_context_entries.sql     new table, messages columns
│   └── src/
│       ├── schemas/chats.ts                       agentContextEntries, messages columns
│       ├── routes/chats/context.ts                new routes
│       ├── services/domain/agent-context.ts       append, read, retract, backfill
│       ├── services/domain/chats.ts               batch writes convert to entries
│       ├── services/domain/sync-feed.ts           category context-entry
│       └── services/domain/account-files.ts       kind agent-context
└── packages/server-sdk-shared/src/
    ├── agent-context.ts                           entry schema, airi-context/1
    └── project-messages.ts                        the projection
```

### Sequence: a reply with a large tool result

```mermaid
sequenceDiagram
  participant D1 as Device A
  participant OBJ as Object store
  participant API as API
  participant DB as Postgres
  participant D2 as Device B
  D1->>API: upload session for blob (agent-context)
  API-->>D1: signed URL
  D1->>OBJ: PUT tool output bytes
  D1->>API: POST /chats/:id/context [turn with blob ref]
  API->>DB: insert entry + projected message, one transaction
  API-->>D2: sync:changes (entry, message)
  D2->>D2: project public part, show the reply
  D2->>API: GET blob link when the user opens the tool record
  API-->>D2: signed URL
  D2->>OBJ: GET bytes
```

## Scope and non-goals

- In scope: the entries table, the routes, the feed category, the read model, the conversion, the blob kind, and the limits config.
- Not in scope: the group chat speaker policy and the group chat UI.
- Not in scope: end-to-end encryption. The client document records it as an owner decision.
- Not in scope: the removal of `extra` and of `chat:send`. They go in phase 4.

## Test plan

- Append: an entry that arrives twice is stored once. An entry over the config limit gets `413`. A blob id of another account gets `403`.
- Read model: an append writes the message in the same transaction. A `revise` updates it, and a `retract` deletes it and empties the target payload and its blobs.
- Views: a read without `view` returns no private entry. A private entry reaches only the devices of the chat owner.
- Conversion: a message with full `extra`, a message with cut `extra`, and a message without `extra` each give entries. A second backfill writes nothing.
- Old clients: a `chat:send` write and a batch write give entries and messages that a new client reads.
- Two instances with local Redis: an append on one gives `sync:changes` on a socket of the other. An entry over 64 KB pushes no content.

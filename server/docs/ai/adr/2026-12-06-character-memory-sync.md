# Character memory sync

Status: accepted

## Context

Long-term memory lives in IndexedDB on one device (`docs/ai/adr/2026-10-10-skills-automations-and-memory.md`). A character that the user opens on another device knows nothing that it learned on the first one.

On 2026-12-06 the owner decided that a character syncs as one whole: its card, its chats, its models, and its memory. Memory sync is on by default, under the `characters` switch (`docs/ai/adr/2026-11-03-device-sync-switches.md`).

The memory store was made for a later sync. Each entry has a stable id, an `updatedAt`, and an owner card (`persona`). A removal leaves a tombstone.

## Decision

- Memory uses `createFieldSyncStore` (`2026-10-06-document-sync.md`) with the tables `character_memories` and `character_memories_fields`.
- One document holds the memories of one card. Its id is the card id.
- The document `~general` holds the memories that belong to no card. Card ids are nanoids, which never contain `~`.
- One field is one memory. The key is `/<memory id>`. The value is `{ description, body, date?, updatedAt }`, and the server checks this shape. `date` is the `YYYY-MM-DD` day that an import from another AI app sets.
- A removed memory is a removed field. The local tombstone becomes the removal.
- Two devices that change one memory give a conflict copy of the document, as for cards. The copy holds the local memories under new ids, so no fact is lost.
- Limits: 201 documents (200 cards and `~general`), and 8 MiB of current values. History: 20 revisions for each memory, 30 days for a deleted document, 32 MiB in total.
- Account deletion removes the memory content through the user deletion service, as for cards.
- A reset of the local data in Settings, Data deletes only the entries on the device. It also forgets the memory sync state, so the next run reads the account as a new device does and downloads the memories again. Without this, the next run sends every missing entry as a removal.
- The sync runs only behind the Cloud flag `memory-sync`, under the `characters` sync switch.
- `GET /` returns `{ documents }` and `GET /:id/history` returns `{ history }`, because the shared document sync client reads these shapes. This is the same known deviation as the card routes.

The 30-day retention of a deleted document matches the card retention. A deleted card goes to the local recycle bin with its memories. When the bin purges the card, the memory store removes its entries, and the next run removes the document in the account.

### Local writes during a run

`synchronize` reads the local documents and applies the remote changes in one task. The memory entries live in IndexedDB, so the client cannot write them without an `await`. The client therefore:

1. Reads the stored records before the run. This is the local side that `readLocal` returns.
2. Applies each remote change under the memory lock, only if the stored record is still the one that the run read.
3. Returns a document with a skipped change as `rejected`. The sync state of that document stays, and the next run compares it again.

## Module graph

```mermaid
graph TD
  Routes[routes/character-memories] --> Service[services/domain/character-memories]
  Service --> Store[field-sync store]
  Store --> Tables[(character_memories, character_memories_fields)]
  Deletion[UserDeletionService] --> Service
  Client[stage-ui memory store] --> Sync[libs/document-sync]
  Sync --> Routes
  Client --> Repo[(IndexedDB memory records)]
```

## Affected files

```text
server/apps/api/
  drizzle/0039_character_memories.sql
  src/app.ts
  src/schemas/character-memories.ts
  src/schemas/index.ts
  src/services/domain/character-memories.ts
  src/routes/character-memories/index.ts
packages/stage-ui/src/
  database/repos/document-sync.repo.ts
  database/repos/memory.repo.ts
  libs/feature-flags.ts
  libs/memory-sync/
  stores/memory.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Device A
  participant S as API
  participant B as Device B
  A->>A: The character writes a memory
  A->>S: PUT /api/v1/character-memories/<card id>
  S-->>A: Document with revision
  B->>S: GET /api/v1/character-memories
  S-->>B: Documents
  B->>B: Writes the new memory under the memory lock
```

## Scope and non-goals

- Out of scope: memory of group chats, and a memory index that keeps private chats out of retrieval.
- Out of scope: end-to-end encryption. The server stores memory as plain JSON, the same as cards and chats.

## Test plan

- Service tests on PGlite: the two documents, validation of keys and values, removal, the snapshot before a deletion, and account deletion.
- Client tests: the split and join of memory documents, a skipped apply after a concurrent local write, and a conflict copy.
- Browser test with two profiles of one account: a memory written on one device reaches the other.

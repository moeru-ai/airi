# Permanent erasure of a synchronized memory

Status: proposed

## Decision

A device can edit a memory while another device erases it. The owner expects the erasure to win even if the edit arrives last.
Ordinary field removal still permits restoration from a snapshot. Permanent erasure uses a separate operation.

- A memory has one stable ID across all cards and the general document of one account.
- `POST /api/v1/character-memories/erasures` takes `{ ids: string[] }` with 1 to 1,000 distinct memory IDs. The client confirms the selection before sending it.
- The API locks the account, records the IDs, removes every revision of the matching fields and updates the change feed in one transaction.
- A retry returns 204. It cannot remove other fields. A 204 confirms the database operation. An offline device still needs to synchronize.
- `GET /api/v1/character-memories/erasures` returns `{ records: string[] }` for the authenticated account. Devices exclude these IDs before creating conflict copies or restoring a document.
- A write that sets an erased key fails with 409. The client must reload the list and retry unrelated edits.
- The erasure table holds only owner IDs and field keys. Account deletion clears it. The snapshot retention limit does not apply to this table.
- A synchronized memory can have a boolean `disabled` field. A disabled memory keeps its content for a manual restore.

### Devices that can read the lifecycle state

Clients declare `X-AIRI-Memory-Protocol: 2` on memory and feed requests. The header declares capability. The session still determines ownership.
The first erasure or disabled write restricts the account's memory sync to these clients. Other data and unaffected accounts keep their existing routes.
An empty key in the erasure table marks a disabled write. No memory ID can produce this reserved key. The list excludes it.
The marker survives a manual restore because older devices can still hold stale copies.
Under the account lock, the API rejects incompatible writes with 409. The direct read routes reject incompatible reads.
The feed omits protected memory documents for older clients. Socket notifications carry only cursors for those changes.
After an upgrade, the device needs a fresh memory snapshot. Older devices can still have offline data.

## Scope

Only character memory enables this operation. The account lock also protects moves between a card and the general document.
The API does not infer identity from text. An independent entry with another ID requires its own selection.
The client controls local history, source excerpts, search results and the confirmation screen.
The API cannot remove data from offline devices or external backups. All API instances need the write guard before clients enable erasure.

## Module graph

```mermaid
graph TD
  Client[Stage memory sync] --> Route[Authenticated field sync routes]
  Route --> Store[Field sync store]
  Memory[Character memory service] --> Store
  Store --> Fields[(Current and past field rows)]
  Store --> Erasures[(Erased memory keys)]
  Store --> Feed[Account change feed]
```

## Affected files

```text
server/apps/api/
  drizzle/0045_character_memory_erasures.sql
  drizzle/meta/
  src/schemas/character-memories.ts
  src/services/domain/character-memories.ts
  src/services/domain/field-sync/
  src/services/domain/sync-feed.ts
  src/routes/field-sync/
  src/routes/sync/
packages/stage-ui/src/
  libs/memory-sync/
  stores/memory.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Owner device
  participant API
  participant DB
  participant B as Offline device
  A->>API: POST confirmed IDs
  API->>DB: Lock account and persist erased keys
  API->>DB: Purge revisions and record document changes
  DB-->>API: Commit
  API-->>A: 204
  B->>API: PUT an erased key
  API->>DB: Check erased keys under the account lock
  API-->>B: 409
  B->>API: GET erasures
  API-->>B: Erased IDs
  B->>API: Retry unrelated edits
```

## Test plan

Verify owner isolation, validation, idempotence, historical snapshots, moves, ordinary removal, offline edits, change notifications and account deletion.
Test a memory erased before its first upload. Check that other document kinds keep their conflict and restore behavior.
Check legacy reads, writes, snapshots, socket notices and feed responses before and after the first protected operation.

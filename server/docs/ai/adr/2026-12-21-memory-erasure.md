# Permanent erasure of a synchronized memory

Status: proposed

## Decision

A device can edit a memory while another device erases it. The owner expects the erasure to win even if the edit arrives last.
Ordinary field removal still permits restoration from a snapshot. Permanent erasure uses a separate operation.

- A memory has one stable ID across all cards and the general document of one account.
- A merge adds `mergedIds` to the surviving field value. Each ID identifies another member of the same fact.
- The API records these links only for accepted fields, under the account lock. A later edit or history cleanup cannot detach an ID.
- The group key is the surviving ID. A write to a member or a write that omits a known member fails with 409.
- A device removes each source before the merge or in the same push. A conflict on either side prevents a partial merge.
- A paused source or target keeps a new merge paused. A later edit of the complete group can resume it.
- The account lock orders pause changes across API instances. A pause marker stores only the owner and the field key.
- Removing a field before a merge leaves its marker intact. A paused merge transfers the marker to the surviving ID.
- An accepted active edit clears the marker. Erasing the group or deleting the account also clears it.
- Snapshot cleanup cannot remove these markers. A device can still restore a card without merging its memories.
- `POST /api/v1/character-memories/erasures` takes `{ ids: string[] }` with 1 to 1,000 distinct memory IDs. The client confirms the selection before sending it.
- The client includes all known members of each selected fact. The API also includes members that another device merged before the request obtained the lock.
- In one transaction, the API locks the account, removes the groups, records their IDs, removes all matching revisions and updates the feed.
- A retry returns 204. It cannot remove other fields. A 204 confirms the database operation. An offline device still needs to synchronize.
- `GET /api/v1/character-memories/erasures` returns `{ records: string[] }` for the authenticated account. Devices exclude these IDs before creating conflict copies or restoring a document.
- A write that sets an erased key or names one in `mergedIds` fails with 409. The client must reload the list and retry unrelated edits.
- The erasure table holds only owner IDs and field keys. Account deletion clears it. The snapshot retention limit does not apply to this table.
- A synchronized memory can have a boolean `disabled` field. A disabled memory keeps its content for a manual restore.

### Devices that can read the lifecycle state

Clients declare `X-AIRI-Memory-Protocol: 3` on memory and feed requests. The header declares capability. The session still determines ownership.
The erasure routes require protocol 3. The first erasure, merge or disabled write restricts the account's memory sync to these clients.
An empty key in the erasure table marks a merge or disabled write. No memory ID can produce this reserved key. The list excludes it.
The marker survives a manual restore because older devices can still hold stale copies.
Under the account lock, the API rejects incompatible writes with 409. The direct read routes reject incompatible reads.
The feed omits protected memory documents for older clients. Socket notifications carry only cursors for those changes.
After an upgrade, the device needs a fresh memory snapshot. Older devices can still have offline data.

### Change notifications

Each transaction that adds an erasure marker records a change under `character-memory` with an empty entity ID. Document IDs cannot be empty.
The feed sets `memoryErasuresChanged` on the page that consumes this row. A client then reads the erasure list before it applies memory changes.
The row advances the cursor even for an ID that no device has uploaded. A retry that adds no marker sends no notification.

### Deployment and rollback

Apply migrations 0045 and 0046 before enabling protocol 3. Migration 0046 adds the merge groups, their index and the pause markers.
Earlier servers reject fields with `mergedIds`, so no stored groups need conversion.
Each member has one group per owner. Deleting the account removes the groups and markers.
Deploy the API and shared feed schema before the Stage client. The client reads the erasure list before it reconciles memory edits.
Drain older API instances before enabling pauses, merges or erasures. Older servers cannot enforce these rules.
If you roll back the API after any of these operations, stop memory sync and exclude memories from the feed.
Keep all three tables until a protocol 3 server resumes service. A rollback cannot restore erased content.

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
  Store --> Groups[(Merged memory keys)]
  Store --> Pauses[(Paused memory keys)]
  Store --> Feed[Account change feed]
```

## Affected files

```text
server/apps/api/
  drizzle/0045_character_memory_erasures.sql
  drizzle/0046_character_memory_merges.sql
  drizzle/meta/
  src/schemas/character-memories.ts
  src/services/domain/account-changes.ts
  src/services/domain/character-memories.ts
  src/services/domain/field-sync/
  src/services/domain/sync-feed.ts
  src/routes/field-sync/
  src/routes/sync/
server/packages/server-sdk-shared/src/sync.ts
packages/stage-ui/src/
  libs/account-sync/
  libs/memory-sync/
  stores/memory.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Owner device
  participant API
  participant DB
  participant B as Second device
  A->>API: POST confirmed IDs
  API->>DB: Lock account and collect all members of the selected groups
  API->>DB: Delete the groups and persist erased keys
  API->>DB: Purge revisions and record document changes
  DB-->>API: Commit
  API-->>A: 204
  alt Device received the notice
    API-->>B: Cursor only
    B->>API: Read changes since the previous cursor
    API-->>B: memoryErasuresChanged
  else Device missed the notice
    B->>API: PUT an erased key
    API->>DB: Check erased keys under the account lock
    API-->>B: 409
  end
  B->>API: GET erasures
  API-->>B: Erased IDs
  B->>API: Retry unrelated edits
```

## Test plan

Verify owner isolation, validation, idempotence, historical snapshots, moves, ordinary removal, offline edits, change notifications and account deletion.
Test a memory erased before its first upload. Check that other document kinds keep their conflict and restore behavior.
Check legacy reads, writes, snapshots, socket notices and feed responses before and after the first protected operation.
Check transitive merges, stale edits, rejected conflicts, history pruning, pagination and marker retries.

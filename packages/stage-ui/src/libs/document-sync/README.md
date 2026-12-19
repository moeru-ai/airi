# document-sync

Synchronizes small documents of one user between devices. It resolves conflicts for each field, not for each document.

## What it does

- A document is a set of independent fields. You select the fields.
- A field that one device changed takes that change.
- A field that two devices changed takes the server value. The local document becomes a conflict copy, so no change is lost.
- An edit has priority over a deletion from another device.
- Only a deletion record of this device sends a deletion. A document that is missing on this device, with no deletion record, comes back from the server.
- The module works offline. It sends the local changes on the next run.
- The server keeps past revisions of each field. A feature that passes `history` to `createFieldSyncStore` can list them and read the content at a past revision.

## When to use it

- One user owns the documents and edits them on more than one device.
- The documents are small. Each run reads all documents of the feature.
- You set limits for the account (`limits` of `createFieldSyncStore`). A feature that stores more than a few megabytes for one account needs another design.

## When not to use it

- Append-only data with a large volume, for example chat messages. Use the chat synchronization.
- Files. Store the file in object storage and synchronize its description.
- Secrets. The server stores the values as plain JSON.

## How to add a feature

Each feature owns its tables and its rules. The server and the client share the algorithm, the routes, and the change feed.

Server, in `server/apps/api`:

1. Add the category and its change set key to `documentChangeSetKeys` in `server/packages/server-sdk-shared/src/sync.ts`.
2. Declare the tables with `defineFieldSyncTables('<name>')` in a schema file, and generate the migration. `schemas/account-documents.ts` is the example.
3. Create the store with `createFieldSyncStore(db, { documents, fields }, { validate, limits, history, sync: { category } })`. Put every rule about the content in `validate`. Pass `history` to keep past revisions.
4. Add the store to `createDocumentStores`, and its path to `documentRoutes`, in `services/domain/document-stores.ts`. The routes, the feed, the pushes, and the account deletion follow from there.

Client, in `packages/stage-ui`:

1. Write a function that splits a document into fields, and a function that joins the fields. Keep values that must change together in one field.
2. Call `synchronize` with a client for the route, the stored sync state, and the functions that read and write the local documents.
3. Keep a deletion record for each document that the user deletes, and return the ids from `readDeleted`. Do not infer a deletion from a missing document.
4. Call `history` and `snapshot` on the client of `createDocumentSyncClient` to read past revisions. Both return `null` when the document, or that revision of it, is gone.

`server/apps/api/src/services/domain/character-cards.ts`, `stores/modules/airi-card.ts`, and `libs/character-card-sync/card-fields.ts` are the reference use.

```ts
import { createDocumentSyncClient, synchronize } from '../libs/document-sync'

await synchronize({
  client: createDocumentSyncClient({ serverUrl, path: '/api/v1/character-cards', fetch: authedFetch }),
  state: await documentSyncRepo.getState('character-cards', userId) ?? { documents: {} },
  saveState: state => documentSyncRepo.saveState('character-cards', userId, state),
  isCurrent: () => currentUserId() === userId,
  readLocal: () => splitAll(localDocuments),
  readDeleted: () => deletedDocumentIds(),
  applyLocal: async changes => ({ rejected: writeLocalDocuments(changes) }),
})
```

## Extending the tables

A feature can add columns, indexes, and other tables. An added column must accept `null` or have a default. The store inserts a document row with only `ownerId` and `documentId`, and the compiler does not catch a required column.
For a required value, store it in a field, or in another table that has the key `(ownerId, documentId)`.

## Rules for the caller

- `applyLocal` must write the local documents before it awaits anything. The run compares and writes in one task.
- A field value must not be `null`. Omit the field.
- Run one synchronization at a time for each feature and account. `libs/sync-runner` does this, and decides when a run starts.
- `synchronize` returns the documents that the server refused with 400 or 413. Show the user that these documents stay on the device. The run does not stop for them.
- `applyLocal` returns the ids of the documents that it could not apply, for example because the content is invalid. The run then keeps their sync state, so the next run compares them again.
- A reset of the device data must remove the deletion records too. The reset keeps the copies in the account.
- Do not create a document with the same id on every device. Two devices then send different content for one document, and the second device gets a conflict copy. Create the document on one device, or give each copy its own id.
- The legacy built-in character card `default` is the one exception. Clients from before the starter template create it on every device and send only its edits. `readLocal` leaves out the parts that equal the built-in content, and `applyLocal` adds them back. See `docs/ai/adr/2026-11-24-starter-character-template.md`.

## Fields that reference device-local resources

A document field can reference a resource that stays on one device, for example an Avatar Model or a local voice pack.

- The reference synchronizes like other fields.
- Each device checks when it reads the reference whether it can load the resource. If it cannot, it shows a fallback and does not change the document.
- Only an explicit user action changes such a reference, for example a deletion or a document edit.
- Startup initialization must not backfill references that another device removed.
- A remote edit to the active document keeps the runtime selection of this device if the updated document still lists it.

The design record is `server/docs/ai/adr/2026-10-06-document-sync.md`.

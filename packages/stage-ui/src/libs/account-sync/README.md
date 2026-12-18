# account-sync

Exchanges the changes of each kind of data with the account of the user. It decides when and in which order. Each kind decides what it exchanges.

## What it does

- `SyncEngine.run` reads the change feed of the account (`GET /api/v1/sync/changes`) after the stored cursor. It gives each page to the kinds, and saves the cursor after the device stored the page. Then each kind sends its local changes.
- `SyncEngine.handleEvent` takes a `sync:changes` event of the socket. An event that follows the stored cursor is applied without a request. An event with a gap, or without content, returns `false`, and the caller starts a run.
- A cursor that the account refuses makes each kind forget the account state, and the read starts from `0`.
- The engine reports `syncing`, `idle`, or `failed` with a reason. `stores/account-sync.ts` shows the report.

## When to use it

- A kind of data of the signed-in account syncs between devices, and the API records its changes in the account change feed.

## When not to use it

- The API has no change feed for the data.
- Character cards and memory keep their merge rules in `libs/document-sync`. `document-feed.ts` gives them a kind: the feed fills a mirror of the account documents, and their run reads the mirror instead of the full list.
- Display models keep their merge rules in their store. `item-mirror.ts` gives them a kind: the feed fills a mirror of whole items, and their run reads it instead of the full list.
- Settings and recipes have no run of their own. `document-collection.ts` gives them a kind: the feed fills the mirror, and the push step of the engine runs `synchronize` of `libs/document-sync` against it.
- Provider connections are settings. See "Settings" below.
- The data is a file outside the account file directory. Use `libs/file-transfer`, and let a kind start or retry the transfers.

## Settings

`settings-collection.ts` syncs the settings of the profile: one account document for each sync group, one field for each setting.

- `characters` follows the `characters` switch. `preferences` and `providers` follow the `settings` switch. Settings of `none` stay on the device.
- A setting that declares `entries` syncs each entry of its record as one field, `/<feature>/<name>/<id>`. `providers.configured` does: each provider connection is one field, and its validation status stays on the device.
- A secret setting, and each entry of a secret setting, goes as a sealed field: the push marks it `secret`, the server encrypts it, and a pushed event of its document carries no content.
- `stores/providers/config.ts` sends nothing itself while the account sync runs. Without the account sync, it keeps its own provider sync.

## Files

`file-kind.ts` syncs the account file directory: backgrounds, journal and selfie images, stage backdrops, stickers, and MMD motions. `stores/account-files.ts` holds one adapter for each kind.

- The account file id is the local id in base64url, so every device names a file the same way.
- The kind keeps the directory of each account in the profile. A deletion needs a record from `recordDeletion`. A missing file is never a deletion.
- Bytes download when a store needs them, through `useAccountFilesStore().fetchBytes`. The stores listen on `airi:account-files` and read again.
- Backgrounds and backdrops live in the device storage that every profile reads. `accountOwnerId` keeps a file of one account away from another account.
- Data that the bytes and the name cannot hold goes in the `metadata` of the file, at most 4 KiB of JSON. A sticker keeps its entry and emotions there, and a journal or selfie image keeps its character and prompt.
- A local change of the name or the metadata wins over the account, and the push sends both with the revision that the device read.
- An adapter validates the metadata in `applyRemote`, because it comes from the network.
- One sticker file is one image version. The old version leaves the account only after the account holds the new one. A removal from the account drops the sticker entry, and a later version adds it again.

## How to add a kind

1. Add the category to the feed of the API. See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
2. Write a `SyncKind`:
   - `push` sends the local changes in batch requests with client-made ids. It throws for a failure that can pass, and returns the items that the account refused.
   - `apply` writes account changes to the device. An item can arrive in an event and in a page, so a second arrival must change nothing.
   - `reset` forgets what the device knows about the account state of the kind.
3. Add the kind to the engine in `stores/account-sync.ts`, with `isEnabled` for its sync switch. The engine leaves a kind that is off out, and reads the feed from the start when the kind turns on.

A field-sync feature without a run of its own needs no `SyncKind`. Write a `DocumentCollection` with the rules of `synchronize`, and pass it to `createDocumentCollectionKind`. `settings-collection.ts` is the example: one document for each sync group, one field for each setting.

`libs/chat-sync/sync-kind.ts` is the reference use.

## Rules for a kind

- Read the current local state at the start of each step. Do not keep a queue in memory.
- Call `context.isCurrent()` before each request and before each write. After an account change, a request carries the token of the new account.
- A local change that the account does not have wins over an account change of the same item. Mark the item, and let the next push send it.

The design record is `docs/ai/adr/2026-12-06-account-sync.md`.

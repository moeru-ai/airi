# One sync engine and one sync status for the account

Status: accepted. The owner approved the design on 2026-12-07. Phase 1 is implemented with this document. Phases 2 to 4 are planned.

The server side of this design is `server/docs/ai/adr/2026-12-06-account-change-feed.md`. This document replaces the sync mechanics in `2026-11-03-device-sync-switches.md`. The switches of that document stay.

## Context

A signed-in app syncs four kinds of data, and memory is the fifth. Each kind has its own code, its own schedule, and its own way to report a problem. The paths below are relative to `packages/stage-ui/src`. Each was read on `origin/main` at `726f32d59`.

| Data | Code | Schedule | Local queue | Reports a problem |
| --- | --- | --- | --- | --- |
| Chats and messages | `stores/chat/session-store.ts` (2498 lines, the sync is about 900 of them), `libs/chat-sync` | At each WebSocket open | An outbox, tombstones, `cloudTitlePending` | Only `console.warn` |
| Character cards | `stores/modules/airi-card.ts`, `libs/document-sync`, `libs/sync-runner` | Account change, local change, focus, visibility, online. No poll. | None. Each run compares all cards. | A mark for a refused card. A failed run only logs. |
| Display models | `stores/display-model-cloud.ts`, `libs/sync-runner`, `libs/file-transfer` | The same events, and a poll every 10 minutes | A stored upload queue | A status and an error text for each model |
| Providers | `stores/providers/config.ts` | Its own timer every 5 minutes, and after each change | A dirty mark, `pendingDeletes` | Nothing. Each `catch` is empty. |
| Memory | `stores/memory.ts` | Device only | | |

Problems that the owner sees, with their cause:

- **A reconnect costs one call for each chat.** `reconcileCloudSessions` calls `pullCloudMessages` for each synced session, because the only cursor is inside one chat.
- **Chats do not sync without a socket.** `pullCloudMessages` and `drainOutboxBatch` return when the socket is not open.
- **A change on another device arrives late or never.** Cards have no poll. A card that another device edits arrives only after a focus or a local change.
- **A stuck item is invisible.** An outbox entry stops after its last attempt and stays. `outboxPendingCount` exists, and no component reads it.
- **A deleted message returns on a new device.** The deletion is local.
- **The sync state is in many places, and chats have none.** The list is below.

### Where the interface shows a sync state today

| Data | Place | What it shows |
| --- | --- | --- |
| Characters | Each row of the Characters list, and the header of the character page | A cloud icon: synced, waiting, refused |
| Characters | A fixed line "Characters sync to your account" on the Characters page | Always the same icon |
| Characters | A toast after a conflict copy, and the copy as a new character | |
| Characters | "Recently deleted" and "History" | Lists from the account, not a sync state |
| Providers | Each provider tile | A cloud icon: synced, waiting, not uploaded |
| Display models | Each model card in the selector and the library | A line with seven states, a progress bar, an error text |
| Display models | The phone model strip, and the stage message "This model is not on this device" | A cloud icon or a spinner |
| Chats, messages | Nowhere | |
| Memory | Nowhere | |
| The account as a whole | Nowhere | |
| Settings > Account > Sync | Two switches: "Characters and chats", "Providers" | On or off, not a state |

### What the device stores, and what syncs

The owner asked on 2026-12-06 that each client resource that can sync does sync, in phases. This is the inventory of the persisted state. A phase number means that the design syncs the item in that phase.

| Data | Stored in | Today | Design |
| --- | --- | --- | --- |
| Chats, messages, images of messages | IndexedDB | Synced, text and images only | Phase 1, with the rest of this group |
| Deletion of one message | IndexedDB | Device | Phase 1 |
| Pin and archive of a chat | IndexedDB | Device | Phase 1 |
| Imported chats and their mark | IndexedDB | Device | Phase 1. They sync as each other chat. The mark is client metadata. |
| Thinking text, tool calls, cards, stickers in a message, citations | IndexedDB | Device | Phase 1, as `extra` of the message |
| Interrupted replies, replies that the character starts, notices | IndexedDB | Device | Phase 1. They are part of the history that the user sees. |
| Tool, system, and error messages. Turns with recorded audio. | IndexedDB | Device | Device. They are records of one run, and the audio is large. |
| Hidden task chats, scene chats | IndexedDB | Device | Device. They belong to a task or a scene on one device. |
| Character cards | localStorage | Synced | Phase 2 moves them to the engine |
| Display model files | IndexedDB | Synced | Phase 2 moves them to the engine |
| Provider configs with API keys | localStorage | Synced | Phase 2 moves them to the engine |
| Memory | IndexedDB | Device | Phase 2 |
| Backgrounds of a character (scene, journal, selfie images) | IndexedDB | Device, although cards sync the id of the active one | Phase 3, as files |
| Backdrop gallery of the stage | IndexedDB | Device | Phase 3, as files |
| Stickers | IndexedDB | Device | Phase 3, as files |
| MMD motion files | IndexedDB | Device | Phase 3, as files |
| Recipes | IndexedDB | Device | Phase 3, as documents |
| Saved tool cards | localStorage | Device | Phase 3, as documents |
| Settings of one display model: position, scale, camera, expressions | localStorage | Device | Phase 3, one document for each model |
| Preferences: language, theme color, send mode, the chosen models for chat, speech, hearing, and vision, hearing options, who owns a wake word, finished onboarding steps, dismissed hints | localStorage | Device | Phase 3, one preferences document |
| Keys of web search, Discord, Photon, and image generation | localStorage, and a file on desktop | Device | Done, 2026-12-19: sealed fields of the `providers` setting group, under the `settings` switch. |
| Voiceprints | localStorage | Device | Device. They are biometric data, and the code says that they never leave the device. |
| Microphone and speaker choice, volume, mute | localStorage | Device | Device. They name hardware. |
| Render scale, frame rate, multisampling | localStorage | Device | Device. They follow the graphics power of the device. |
| Window positions and sizes, always on top, chat window mode, shortcuts | Desktop files | Device | Device |
| Screen ambient light, controls island, panel widths | localStorage | Device | Device. They follow the screen. |
| Local connections: server channel, MCP command, Home Assistant, Factorio, ComfyUI address | localStorage, desktop files | Device | Device. They point to the local network or to a local program. |
| Sign-in tokens, sync switches, feature flag choices, developer options | localStorage, desktop files | Device | Device |
| Downloaded local models, unpacked model caches, last tool results, traces, logs | OPFS, IndexedDB, desktop files | Device | Device. The app can make them again. |

The mount `outbox` (`airi-sync-queue`) of `database/storage.ts` has no user. The queue of section 3 takes it.

## Decision

### 1. One engine runs the sync of each kind of data

`libs/account-sync` holds a `SyncEngine`. A kind of data registers a `SyncKind`:

```ts
interface SyncKind {
  key: string
  /** The feed categories that this kind reads. */
  categories: readonly SyncCategory[]
  /** Sends the local changes in batch requests. Returns what still waits and what the account refused. */
  push: (context: SyncRunContext) => Promise<SyncPushResult>
  /** Writes account changes to the device. A second arrival of an item changes nothing. */
  apply: (changes: SyncChangeSet, context: SyncRunContext) => Promise<void>
  /** Forgets what the device knows about the account state of this kind. Runs after a reset. */
  reset: (context: SyncRunContext) => Promise<void>
}
```

One run does this:

1. `GET /api/v1/sync/changes?since=<cursor>` until `hasMore` is false. Each page goes to `apply` of the kinds. The engine saves the cursor after the device stored the page.
2. `push` of each kind.

The feed comes first. The device then knows a deletion of another device before it sends its own changes.

The engine keeps `libs/sync-runner`: one run at a time, one queued run, and retries after a failure. `stores/account-sync.ts` owns the engine and adds the triggers:

- The events of `watchSyncTriggers`: account change, local change, focus, visibility, online, start.
- `sync:changes` from the socket. The engine applies the content of the event when the event follows the stored cursor, without a request. When the event shows a gap, or has no content, the store starts a run.
- A run after each socket open. It reads what the device missed without a socket.
- A poll: every 60 seconds without an open socket, every 10 minutes with one.

The cursor is stored for each account on the device, next to the data. The first sync of a device and a new account read from `0`. After the account refuses a cursor, each kind forgets the account state and marks its items, the read starts from `0`, and the device sends its items again. The device deletes nothing of the user in that case.

One window runs the engine. The store uses `pinia-plugin-synced`, as the card sync does. The other windows read the status and route a request to the leader.

Without an account, the engine does not start. Each function works on the device, as today.

### 2. REST is the truth, and the socket delivers changes early

- Each write and each read of history uses REST. No category sends data on a socket.
- The socket pushes each change with its content, by the owner's decision of 2026-12-07. A push and a page of the feed have one shape, and both go to the same `apply` of a category. `apply` stores an item by its id, so an item that arrives twice is stored once.
- The engine saves the cursor of a pushed event after the device stored its content, as for a page of the feed.
- The socket client of `libs/chat-sync/ws-client.ts` keeps its connection, its authentication, and its reconnect. It loses `sendMessages` and `pullMessages`. Its `newMessages` handler becomes a `sync:changes` listener for each category. It moves to `libs/account-sync`.
- A device that cannot open a socket syncs by the poll. It gets a change of another device at most 60 seconds late.

The reply of a model, speech, and calls keep their streams. The server document lists them. None of them carries sync data.

### 3. Chat sync leaves the session store

`stores/chat/session-store.ts` keeps the sessions of the device: load, save, create, delete, the index, the active session. It gives the sync a small surface, `accountSyncHost`: read a session, change a session in one task with its read and write, remove a session, and set or clear the mark of a session.

The code of the sync from before stays in the session store while the flag exists. With the flag on, the store opens no socket and sends nothing. Phase 4 removes that code.

`libs/chat-sync/sync-kind.ts` holds the kind. It keeps no queue of operations. It compares states, as `libs/document-sync` does:

- **Mark.** Each local save of a session increases `syncDirty` in its metadata. A session without `cloudChatId` also counts as marked: the account never got it.
- **Account state.** For each chat, the device stores a hash of the chat fields and of each message that the account holds (`database/repos/account-sync.repo.ts`).
- **Push.** For each marked session, the kind sends the chat fields, each message whose hash differs from the account state, and a deletion for each message of the account state that the device no longer has. It uses `POST /api/v1/chats/batch`, in requests of at most 50 chats, 5000 messages, and 600 KB. The route compares by id, so a repeated push stores nothing twice. After the requests, the kind saves the account state and clears the mark, unless the session changed during the push.
- **Deleted chats.** The list of deleted chats of the device (`local:chat/tombstones`) is sent as deletions and then emptied.
- **Apply.** For each account item, the kind compares three hashes: the account item, the account state, and the local item.
  - The account item equals the account state: the device already has it. This is the case for each item that the device sent itself.
  - The local item equals the account state: the device has no change of its own, and takes the account item.
  - Another case: the device has a change that the account does not have. The local item stays, the session gets a mark, and the next push sends it.
  - A deletion by another device removes the item on this device.
- **Attachments.** `push` uploads the images of a message first, as today. The message then travels in the same batch as its neighbors.
- **Imported chats.** An imported chat is a chat. It has no mark at first, so the first push sends it with its messages and their times. `staysOnDevice` does not read `imported`, and no sync step reads it. The source and the batch of the import travel in the `metadata` of the chat, which only the interface reads.
- **Full content.** A message sends its plain text and `extra`: the thinking text, tool calls and their results, cards, sticker ids, and citations. `remoteMessageToLocal` rebuilds the message from `extra`. An `extra` over the server limit loses the tool calls first.
- **Order.** A message sends the time at which it was written. A message of the account enters a session before the first message with a later time.
- **A refused chat.** After a refusal by the server (`400`, `403`, `409`, `413`), the kind sends the chats of the request one by one to find the refused chat. That chat stays on the device, shows in the status, and is sent again after its next local change. A network failure ends the run, and the runner tries again.
- **Unsent changes of the sync from before.** At each run, a session with an outbox entry or a waiting title gets a mark, and the outbox is emptied.

At the first run of a device with chats from before, the feed returns each chat and message of the account. A local message that holds more than the plain text of the account, for example the thinking text, stays, and the next push sends it. So the account gets the full content of old chats one time.

Hidden task sessions, recipe sessions, and scene sessions stay on the device.

Not in phase 1: the preview of an image while its original downloads. A message with an image from another device shows after the download.

### 4. The other kinds of data move to the engine

| Data | Change |
| --- | --- |
| Character cards | Done with chats, 2026-12-18. The feed fills a mirror of the account cards (`libs/account-sync/document-feed.ts`), and `synchronize` reads the mirror instead of the full list. Pushes stay one request for each document. The compare of local and synced fields stays, and a deletion still needs a local deletion record (airi#3864). The full list fills the mirror before the first complete feed read. |
| Memory | Done with chats, 2026-12-18, the same way as cards: the feed fills the mirror, and the memory run reads it. The rest of this row is still planned. A category on `libs/document-sync`. It reuses the earlier memory sync work: `libs/memory-sync` (one document for each card, one field for each entry) and `memoryRepo.applySynced` stay. Its own runner, its Web Lock, and its `memory-sync` flag go, because the engine does that work. The field value gets the `date` of an entry. Under the `characters` switch, on by default. |
| Documents of phase 3 | Settings and recipes done, 2026-12-18. Saved tool cards wait for airi#3867. The feed fills the mirror, and the push step of the engine runs `synchronize` against it (`libs/account-sync/document-collection.ts`). A settings document is one sync group of `docs/ai/adr/2026-12-17-local-profiles.md`, with one field for each setting, so two devices that change two settings both win. Two devices that change one setting keep the account value. A device without sync state takes the account value of each setting that the account has, so a new device looks like the old one. Secrets and the `none` group stay on the device. `characters` follows the `characters` switch, `providers` the `providers` switch, and `preferences` syncs whenever the account sync runs. A recipe keeps its content and its approval in one field, so two devices never join the approval of one version with the code of another. |
| Files of phase 3 | Backgrounds of the chat, stage backdrop images, and MMD motions done, 2026-12-18 (`libs/account-sync/file-kind.ts`). The uploads use `libs/file-transfer`, as display models. A file downloads when the device needs it. The account file id is the local id in base64url. Stickers and journal or selfie backgrounds stay on the device: the account file has no field for the emotions of a sticker or the character and prompt of a journal image. |
| Display models | Done, 2026-12-19. The feed fills a mirror of the account directory (`libs/account-sync/item-mirror.ts`), and the run of `stores/display-model-cloud.ts` reads it instead of the full list. The answers of an upload, a rename, and a deletion update the mirror. The upload queue of `libs/file-transfer` stays, and the engine starts its run. The 10-minute poll runs only without the account sync. |
| Providers | Done, 2026-12-19, as settings. See "Provider connections are settings" below. |
| Switches | Done, 2026-12-19. Three switches since 2027-01-02, see "Three switches, and nothing syncs before a choice" below. The engine runs while any switch is on. A kind that is off is left out of the read. When a kind is new to an account, because its switch turned on or the client added it, the engine reads the feed from the start once. |

#### Provider connections are settings

The owner approved on 2026-12-19 one kind of sync data for the provider connections and every setting. A key differs only in how the server stores it.

- `providers.configured` declares `entries`. Each connection is one field of the `providers` setting group, `/providers/configured/<id>`, with its definition and its config. Two devices that change two connections both keep their change. Two devices that change one connection keep the account value, as for every setting.
- The validation status stays on the device. A provider that the sign-in configures never leaves the device. A connection that another device changed runs the checks of the provider store again.
- A secret setting, for example a key of web search, Discord, Photon, or image generation, and each connection go as sealed fields: the push marks them `secret`, and the server encrypts them. A pushed event of a document with a secret carries no content, so the device reads the feed.
- A device that never synced the settings takes the account value of each connection that the account has. The older provider sync kept a config that worked on the device instead. The owner accepted this rule of settings for the connections.
- While the account sync runs, `stores/providers/config.ts` sends nothing itself, and a deletion is the removal of the field. Without the account sync, its timer and the provider routes stay, and the server serves those routes from the same fields. A `NOTICE` names the removal condition.
- The server moves the connections of an account from `user_provider_configs` into the setting document at the first request of the account. See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`, section 5.

#### Three switches, and nothing syncs before a choice

The owner decided on 2027-01-02 that sync stays on by default (opt-out), that the user sees the choice before anything uploads, and that API keys get their own switch. The sign-in dialog shows one main switch with "Advanced options" for each switch.

- **Characters and chats** (`characters`): cards, chats, messages, memory, the `characters` setting group (the settings of each display model), display models, backgrounds, backdrop images, and MMD motions. On by default.
- **Settings** (`settings`): the settings of the `preferences` and `providers` groups that are not credentials, and recipes. Saved tool cards follow it when they sync. On by default.
- **API keys** (`secrets`): each setting declared `secret`, in any group. That is each provider connection (its config holds the address and the key together) and the keys of web search, image generation, Discord, and Photon. Off by default. The provider routes that run without the account sync follow it too.
- Nothing syncs until the user chooses on the profile (`sync.chosen`). The first-run dialog saves the choice before the sign-in starts. A sign-in from anywhere else (the account page, a chat error, the controls island) opens the sync choice dialog after the sign-in, and the sync waits for it. A profile that synced before this change also waits for the dialog once, so its user sees the new switch of API keys.
- A setting whose switch is off is not read, sent, taken, or removed. `DocumentCollection.isFieldSynced` hides its fields from the list of the account and from the sync state, and the run keeps their state for a later switch. The settings collection also leaves them out of the local documents and of the removal check. Without this, a credential left out of the local documents looks like a removal, and the run deletes it from the account and from every other device.
- A device that turned off the earlier `providers` switch keeps `settings` off until the user turns it on. A `NOTICE` in `stores/sync-preferences.ts` names the removal condition.

### 5. A character is one whole

- The `characters` switch covers cards, chats, messages, memory, and display models. `settings` stays separate.
Done, 2026-12-19, as the recycle bin of the device. This replaces the server cascade of the first version of this section.

- Deleting a character deletes its card. The card goes to the recycle bin of each device: the device that deleted it puts it there, and each other device puts it there when the feed reports the deletion. Its chats and memories stay stored, and the lists hide them.
- Restoring a character takes it out of the recycle bin. The next card run uploads it, and the server restores the deleted record. Each other device takes it out of its recycle bin when the feed delivers the card, and its chats and memories show again.
- When the item expires in the recycle bin of a device (`TRASH_RETENTION_DAYS`), the device purges the character: its chats with their copies in the account, and its memories.
- The server does not delete the chats with the card. A deleted message loses its content, so a restore could not bring the chats back.
- The recycle bin works without an account too.

### 6. One sync status

`stores/account-sync.ts` holds what the engine reports, as synchronized state for each window:

```text
state: 'off' | 'idle' | 'syncing' | 'failed'
/** The reason of the last failed run. */
failure?: 'offline' | 'unauthorized' | 'server'
/** The local changes that wait for the account. */
pending: number
/** The items that the account refused. They stay on this device. */
refused: Array<{ kind: string, id: string, reason: 'too-large' | 'invalid' | 'forbidden' | 'conflict' }>
lastSyncedAt?: number
```

**The interface, approved by the owner on 2026-12-07.**

- One entry shows the account state, in Settings > Account > Sync, above the switches. It has three forms: "Everything is synced" with the time, "Syncing 12 chats", and a problem line with its reason and a "Try again" button. A count of refused items shows below it.
- A quiet state shows nothing outside that section. No badge is on the stage, on the chat window, or on a list.
- A local mark stays in two cases only: the server refused this item, or this item is known not to sync. The model card keeps its status line, its progress bar, and its actions, because the user acts on them there.
- Chats and memory get no marks on rows.

Phase 1 adds the entry. The cloud icons of characters and providers go in phase 2, when those kinds report to this status. A mark on the account entry of the settings home for a problem also waits for phase 2.

Rejected: a global indicator in the header or the tray that is always visible. AIRI stays calm, and a healthy sync needs no place on the stage.

### 7. Rollout flag

A Cloud flag `account-sync` gates the engine, registered in `libs/feature-flags.ts`. While it is off, each kind of data keeps its code of today. The team gets it first. The flag and the old code go in phase 4.

## Phases

Update 2026-12-18: the owner asked to build the unified sync now ("你直接把二期做了吧"). Phase 1 and the feed part of phase 2 for cards and memory ship in the same two pull requests, because one server and one client pull request for each step keep the review count low. The cascade of section 5, models, and providers stay in phase 2. All three are done, 2026-12-19.

Each phase is one result for the user, one server pull request, and one client pull request. The ADRs travel with the first pull request that implements them.

| Phase | The user gets | Client pull request |
| --- | --- | --- |
| 1. Chats | Chats sync without a socket. A reconnect is one request. A deleted message stays deleted. Pins, archives, imported chats, and thinking text follow the account. Messages keep their order. One place in Settings shows the sync state. | `libs/account-sync`, `stores/account-sync.ts`, the status entry, the chat kind in `libs/chat-sync`. The session store gives the sync a small surface and keeps the code of the sync from before until phase 4. |
| 2. A character as a whole | Memory follows the account. A character is deleted and restored with its chats and memory. A change from another device arrives in seconds for cards, models, and providers. The cloud icons go, per section 6. | Memory category, cascade, cards, models, and providers on the engine. |
| 3. The other resources | Backgrounds, stickers, recipes, model settings, and preferences follow the account. A new device looks like the old one. | Document and file categories of the inventory. |
| 4. Cleanup | Nothing visible | Removal of the flag and of the old code paths. |

airi#3721 is closed, and phase 1 contains its work. The client takes its request split by size and its one id function for an attachment. It does not take the separate upload of imported chats.

Review findings of airi#3721 that phase 1 keeps covering:

- Check the account before each request, and inside each helper that awaits before it sends.
- A session or a message that arrives during an upload is not lost and not sent twice.
- An upload does not move `updatedAt` of a chat.
- A message keeps its reply link.
- A message can have more than four images.

## Scope and non-goals

- In scope: the engine, the status, the five categories, and the interface of section 6.
- Not in scope: the items that the inventory keeps on the device.
- Not in scope: a change of the conflict rules of `libs/document-sync`.
- Not in scope: `clearModuleProviders`, which clears the provider choice of each synced card from the state of one device.
- Not in scope: analytics events. A candidate table goes to the owner after phase 1.

## Test plan

- Engine: one run at a time, a pushed event that follows the cursor is applied without a request, an event with a gap starts a run, an item that arrives by push and by pull is stored once, the poll interval follows the socket state, an account change stops a run before it writes, a reset removes items that the full read did not return.
- Chat kind: a second push sends nothing, an edit sends one message, a local deletion sends a deletion, a refused chat stays and the others go, an account item that the device sent changes nothing, a local change wins over an account change, a deletion of another device removes the item.
- Status: the count of waiting changes, the refused items, and the reason of a failed run.
- Browser tests with two profiles of one account, against the local backend: a message, a rename, a deletion, a card edit, and a memory entry each reach the second profile with the socket blocked.
- Captures of the Sync section in its three forms, and of a refused character, in the real build.
- Settings: a secret setting and each provider connection go as sealed fields. Two devices that change two connections keep both. The status and the connections of the sign-in stay on the device. A setting of a newer client with entries syncs back unchanged.
- Switches: a device that turned off `providers` keeps `settings` off. While the account sync runs, the provider store sends no request and queues no deletion.

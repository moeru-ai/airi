# Unified client storage with local profiles, IndexedDB settings, and versioned migration

Status: accepted

## Context

A device runs AIRI with or without a signed-in account. Almost half of active desktop users never sign in. Earlier storage scattered client state across 166+ `localStorage` keys, 9 separate IndexedDB databases, and desktop main-process files, while cloud tables used independent schemas.

This layout caused four structural problems:

- Switching accounts on one device uploaded the previous account's cards, memories, and third-party provider keys into the new account.
- Storing character cards, tool cards, and settings in `localStorage` risked the 5 MB quota and lacked structured indexes, revisions, or clean deletion.
- Chat sessions split into separate `'local'` and `<userId>` indexes on the same device, hiding history on sign-out.
- Settings lacked uniform keys, namespaces, and `revision` fields needed for incremental cloud sync.

## Decision

Client storage converges onto three uniform IndexedDB databases with clean boundaries and zero special cases for the initial profile.

### 1. Three-database topology

- **`profile-<id>`** (for example `profile-k7x9m2q4p8n1`): owns all structured user data for one local profile. Profile IDs use 12-character lowercase alphanumeric IDs (`[0-9a-z]{12}`). The initial profile uses the same ID format and storage schema as every additional profile.
- **`device`**: owns lightweight machine-local metadata and hardware settings (`profiles` registry and `device_settings`). This database never syncs to the cloud.
- **`blobs`**: owns heavy binary files shared across profiles on this device (imported Live2D, VRM, K2D models, backgrounds, motions, sticker images, and content-addressed chat media with reference counting). Keeping binaries out of `device` prevents 500 MB+ payloads from blocking `device` schema upgrades or boot hydration.
  - The display model library belongs to the device. Each profile lists every model file of the device, also a file that another account downloaded. The `cloudOwnerId` of a file stays as sync bookkeeping. It does not hide the file.

The server knows only accounts (`userId`). Profiles exist strictly on the client. Each profile binds to zero or one account (`boundAccountId`), and at most one profile on a device binds to the same account.

### 2. Isomorphic stores inside `profile-<id>`

Every synced entity mirrors the cloud record shape (`id` or `key`, `revision`, `updatedAt`, `deletedAt`), while the cloud adds `user_id` ACL enforcement and issues monotonic `revision` values:

- `settings`: structured KV table indexed by `namespace`, `syncGroup`, and `dirty`, storing:
  - `preferences/*` (syncGroup `preferences`): language, theme, send mode, voice mode, memory/card/sticker switches, wake-word owners, onboarding, announcements, checkin preferences, migration batches.
  - `connections/*` (syncGroup `providers`): inference providers, multi-key connections, Artistry, web search, Discord, and Photon credentials (`secret: true` for encrypted cloud storage).
  - `defaults/*` (syncGroup `preferences`): profile-level default model selections and parameters.
  - `modelSettings/*` (syncGroup `characters`): per-display-model camera, scale, position, and expression settings.
  - `sync/*` (syncGroup `none`): local sync category switches for this profile.
- `characters`: character cards (migrated out of `localStorage`).
- `chats` and `messages`: one unified chat space per profile (removing the split between `'local'` and `<userId>`). Hidden task and scene chats set `localOnly: true`.
  - In M1 the chat records stay in `sync_meta` as key-value rows, with the keys of v0. The index of the profile has the key `local:chat:index:profile`. The records that the app keys by the chat space use the same scope: the wakes of recipe cards and the recipe storage.
- `memories`, `recipes`, `recipe_state`, `tool_cards`, `assets_index`, and `trash`: profile-scoped entity stores matching cloud soft-delete (`deletedAt`) and revision semantics.
- `recipe_history`: what each approved recipe did over time. It stays on the device. Schema version 2 adds it, and an app that knows only version 1 still opens the database.
- `sync_meta`: local-only sync cursor, document-sync baselines, outbox queue, and refused items.

### 3. Boot hydration and `localStorage` retirement

- Each app entry point (`stage-tamagotchi`, `stage-web`, `stage-pocket`) awaits `bootstrapClientStorage()` before mounting Vue.
- Bootstrap opens `device`, runs pending migrations, resolves the active profile, opens `profile-<id>`, and preloads `device.device_settings` and `profile-<id>.settings` into an in-memory reactive cache (typically under 30 ms).
- Business stores read synchronously from the cache and write synchronously to memory. The write reaches IndexedDB at the end of the task.
- Dexie.js opens the three databases and runs their transactions. Hand-written IndexedDB helpers and our own `BroadcastChannel` messages are gone.
- Windows converge through IndexedDB. `Dexie.on('storagemutated')` names the keys that any window committed, and each window reads those keys again.
  - The version with the larger `updatedAt` wins. A tie goes to the same version in every window. A local write is always newer than every version the window saw.
  - A write reads the stored version in its own transaction and keeps the newer one. The database never goes back to an older version, and a window that loses takes the stored version.
  - A starting window listens before it reads. Its read and the later changes apply in commit order, so an older row never replaces a newer change.
  - On `pagehide` and on `visibilitychange` to hidden, a window places its uncommitted writes synchronously and commits them. IndexedDB has no synchronous commit, so this is best effort. In that moment such a write can replace a newer write of the same key from another window.
- After boot, the client asks for persistent storage (`navigator.storage.persist()`) at the first user gesture. Without it the browser can evict every database of the origin when the disk is low. Chromium grants it without a prompt from its own signals, Firefox prompts, and Safari can refuse. Cloud sync stays the backup for a refused grant.
- Business code must not read or write `localStorage`. Only two write-only HTML anti-FOUC mirrors (`theme` and `language`) remain in `localStorage` for pre-JS page paint, alongside web/mobile OIDC transport tokens. An ESLint rule forbids direct `localStorage` and `useLocalStorage` calls outside allowlisted infrastructure modules.

### 4. Versioned Migrator (`v0 -> v1`)

- Every `device` and `profile-<id>` database records `meta/schema-version`.
- On upgrade from `v0`, the Migrator creates the initial profile, and migrates all legacy `localStorage` keys, legacy IndexedDB databases (`keyval-store`, `localforage`, `airi-chat-assets`, `airi-memory`, `airi-recipes`, `airi-recipe-storage`, `airi-sticker-library`, `airi-trash`), and desktop `artistry/options.json` into the three-database layout. It then records a migration marker in `device`.
- v0 wrote its key-value records through unstorage. unstorage changes each `/` of a key to `:` before it stores the key. So the Migrator reads `chat:index:<owner>`, not `chat/index/<owner>`. The tests build their v0 records with `normalizeKey` of unstorage, and they read the result through the repositories of the app.
- v0 kept one chat space for each account of the device, and one for the signed-out device. The Migrator keeps the accounts apart:
  - The account that used the device last gets the initial profile. This profile also holds the chats of the signed-out device, and the cards, memories, connections, and settings. Those belonged to the device in v0, so no rule can give them to one account.
  - Each other account that has chats gets its own profile, bound to that account. It holds the chats of that account only: the index, the sessions, the deletion marks, the send queue, the wakes, and the recipe storage. It gets no card sync state. The cards of that account come back from the cloud.
  - A device without account chats binds the initial profile only when exactly one account synchronized on it.
  - A run that stopped before the marker runs again. It finds the profile of an account by the account, so it creates no second profile.
- The Migrator does not remove the v0 records. The `localStorage` keys and the legacy databases stay until M4. A wrong mapping that shows after a release needs the source records, and a device without an account has no other copy.
  - `purgeLegacyV0Storage` removes the kept records. "Delete all data" calls it, because the kept records hold the same chats, cards, and API keys.
  - A single deletion after the upgrade, for example of one API key, does not reach the kept records. They stay on the device until M4 or until "Delete all data".
- Future structural changes (for example Settings Refactor Phase 2) add `v1 -> v2` steps to the same Migrator chain.

### 5. Account binding, switching, and sync guard

- Unbound profiles stay offline. First verified sign-in binds the active profile unless another profile already owns that account.
- Sign-out keeps the active profile and all local data in place and pauses sync.
- Signing into a different account blocks all sync via hard guards (`canSyncAccount` and `ensureAccountProfile`), switches to the existing or new `profile-<id>` for that account, and reloads all open windows.
- "Delete all data" clears the active profile, deletes every non-active `profile-<id>` database, clears `blobs` and `device`, creates one fresh unbound profile, and removes the kept v0 records.

## Milestones

- **M1 (this change):** Three-database client engine (`profile-<id>`, `device`, `blobs`), boot hydration, unified `settings` and `device_settings` runtime, full `v0 -> v1` Migrator, characters and tool cards moved out of `localStorage`, single-profile chat index, hard cross-account sync guards, multi-window reload, and ESLint `localStorage` ban.
- **M2:** Cloud isomorphic tables (`user_settings`, `user_recipes`, `user_tool_cards`, `user_assets`) and unified change feed (`revision` cursor + encrypted secrets).
- **M3:** Settings Refactor Phase 2 and Phase 3 (`v1 -> v2` migration to multi-key connections and role defaults) and multi-profile management UI.
- **Native SQLite (later phase):** the desktop main process and the mobile app move to native SQLite behind the same storage interface. Browser eviction rules do not reach native storage. The browser keeps Dexie.
- **M4:** Remove `v0 -> v1` compatibility migrator and legacy server routes two stable releases after M1 and M2 ship. The same step calls `purgeLegacyV0Storage` once on each device, so the kept v0 records go.

## Test plan

- Unit and browser tests for 3-DB isolation, `onversionchange` auto-close, `deleteDatabase` on profile deletion, IndexedDB index queries (`namespace`, `dirty`, `syncGroup`), and 12-char lowercase ID generation.
- Browser tests with two settings runtimes on one profile: two writes in the same millisecond, an older write that commits last, a window that starts during a write, and the write on `pagehide`.
- Full `v0 -> v1` Migrator tests covering legacy `localStorage` keys, character cards, tool cards, desktop artistry config, legacy IndexedDB stores, the chat index of the profile, and the account of the initial profile.
- Migrator tests for a device that two accounts used: one profile for each account, no chat of one account in the profile of the other, no second profile after a second run, and the kept v0 records with their removal.
- Cross-account sync guard tests across cards, memory, providers, display models, and chat sessions.
- Lint, typecheck, and affected test suites across `stage-shared`, `stage-ui`, `stage-ui-*`, `stage-layouts`, `stage-pages`, `stage-tamagotchi`, `stage-web`, and `stage-pocket`.

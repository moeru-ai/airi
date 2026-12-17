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
- `memories`, `recipes`, `recipe_state`, `tool_cards`, `assets_index`, and `trash`: profile-scoped entity stores matching cloud soft-delete (`deletedAt`) and revision semantics.
- `sync_meta`: local-only sync cursor, document-sync baselines, outbox queue, and refused items.

### 3. Boot hydration and `localStorage` retirement

- Each app entry point (`stage-tamagotchi`, `stage-web`, `stage-pocket`) awaits `bootstrapClientStorage()` before mounting Vue.
- Bootstrap opens `device`, runs pending migrations, resolves the active profile, opens `profile-<id>`, and preloads `device.device_settings` and `profile-<id>.settings` into an in-memory reactive cache (typically under 30 ms).
- Business stores read synchronously from the cache and write synchronously to memory with async IndexedDB persistence and `BroadcastChannel` cross-window sync.
- Business code must not read or write `localStorage`. Only two write-only HTML anti-FOUC mirrors (`theme` and `language`) remain in `localStorage` for pre-JS page paint, alongside web/mobile OIDC transport tokens. An ESLint rule forbids direct `localStorage` and `useLocalStorage` calls outside allowlisted infrastructure modules.

### 4. Versioned Migrator (`v0 -> v1`)

- Every `device` and `profile-<id>` database records `meta/schema-version`.
- On upgrade from `v0`, the Migrator creates the initial profile, attributes it to any prior synced account found in legacy `document-sync-accounts/*`, migrates all legacy `localStorage` keys, legacy IndexedDB databases (`keyval-store`, `localforage`, `airi-chat-assets`, `airi-memory`, `airi-recipes`, `airi-recipe-storage`, `airi-sticker-library`, `airi-trash`), and desktop `artistry/options.json` into the three-database layout, records a migration snapshot marker, and removes migrated legacy `localStorage` keys.
- Future structural changes (for example Settings Refactor Phase 2) add `v1 -> v2` steps to the same Migrator chain.

### 5. Account binding, switching, and sync guard

- Unbound profiles stay offline. First verified sign-in binds the active profile unless another profile already owns that account.
- Sign-out keeps the active profile and all local data in place and pauses sync.
- Signing into a different account blocks all sync via hard guards (`canSyncAccount` and `ensureAccountProfile`), switches to the existing or new `profile-<id>` for that account, and reloads all open windows.
- "Delete all data" clears the active profile, deletes every non-active `profile-<id>` database, clears `blobs` and `device`, and creates one fresh unbound profile.

## Milestones

- **M1 (this change):** Three-database client engine (`profile-<id>`, `device`, `blobs`), boot hydration, unified `settings` and `device_settings` runtime, full `v0 -> v1` Migrator, characters and tool cards moved out of `localStorage`, single-profile chat index, hard cross-account sync guards, multi-window reload, and ESLint `localStorage` ban.
- **M2:** Cloud isomorphic tables (`user_settings`, `user_recipes`, `user_tool_cards`, `user_assets`) and unified change feed (`revision` cursor + encrypted secrets).
- **M3:** Settings Refactor Phase 2 and Phase 3 (`v1 -> v2` migration to multi-key connections and role defaults) and multi-profile management UI.
- **M4:** Remove `v0 -> v1` compatibility migrator and legacy server routes two stable releases after M1 and M2 ship.

## Test plan

- Unit and browser tests for 3-DB isolation, `onversionchange` auto-close, `deleteDatabase` on profile deletion, IndexedDB index queries (`namespace`, `dirty`, `syncGroup`), and 12-char lowercase ID generation.
- Full `v0 -> v1` Migrator tests covering legacy `localStorage` keys, character cards, tool cards, desktop artistry config, legacy IndexedDB stores, unified chat index merge, and legacy synced account attribution.
- Cross-account sync guard tests across cards, memory, providers, display models, and chat sessions.
- Lint, typecheck, and affected test suites across `stage-shared`, `stage-ui`, `stage-ui-*`, `stage-layouts`, `stage-pages`, `stage-tamagotchi`, `stage-web`, and `stage-pocket`.

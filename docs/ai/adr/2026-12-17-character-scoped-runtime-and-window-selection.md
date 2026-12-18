# Character-scoped runtime resolution and per-window character selection

Status: accepted

Supersedes: [2026-11-13-chat-selects-character.md](2026-11-13-chat-selects-character.md)

## Context

`2026-11-13-chat-selects-character.md` tied every chat window to one synchronized `activeCardId`.
When any window opened a chat of another character, `setActiveSession` activated that character globally and moved every other window to that character's index session.
Several runtime flows also read `activeCardId` or global module stores instead of the conversation character:

- External bindings such as Discord and iMessage filtered bound sessions by the active character. Changing the active character started a new session with another character.
- Image journal tools and autonomous artistry read the active card and active artistry store, saving drawings under the wrong character.
- Recipe card asks, tool card generation, terminal auto-approval review, and Spark notifications read global consciousness state.
- Live2D ACT controls were cached only for the active avatar model, so turns for non-stage characters had no expression or motion instructions.

## Decision

### Four ownership scopes

- Account: connections, credentials, default module selections, and user-wide habits.
- Character: persona, model overrides, voice, artistry settings, and Live2D ACT controls.
- Device: microphone, speech transcription, voiceprint, screen capture, beat sync, and rendering settings.
- Window: the conversation and character open in that window (`useWindowCharacterStore`), never synchronized across windows.

### Single runtime resolver and lint guard

- `useCharacterRuntimeConfig()` in `packages/stage-ui/src/stores/character/runtime-config.ts` is the single runtime entry point.
- Every runtime flow with a conversation resolves settings through `resolveForSession(sessionId)`.
- Background flows without a conversation resolve account defaults through `resolveAccountDefaults()`.
- Stage-level notifications without a session or character resolve the desktop stage character explicitly through `resolveStageCharacter()`.
- An ESLint rule in `eslint.config.ts` forbids reading or destructuring `activeCard` and `activeCardId` in runtime stores, services, and tools outside the stage-character owner and bridges.

### Per-window character selection

- `useWindowCharacterStore` keeps the selected character of each window locally and seeds from the desktop stage character when empty.
- `setActiveSession` updates only the current window's character. It does not call `activateCard`.
- Changing `activeCardId` updates only the desktop stage character. Other windows keep their open conversations unless their character was deleted.
- `ensureBoundSession` reuses an existing root session for an external binding as long as its character exists, independent of `activeCardId`.
- `airi-card` caches Live2D controls by display model id so turns for non-stage characters receive their ACT prompt controls.

## Consequences

- Two windows can show conversations of two different characters at the same time while the desktop stage keeps the chosen stage character.
- Discord and iMessage channels keep their bound character when the user switches characters in chat windows.
- Image generation, card asks, tool card rendering, terminal review, and Spark notifications use the target conversation's character.
- A reply or a card of a conversation moves the character on a stage only when that stage shows a character of the conversation. Its voice still plays there.
- New runtime code that reads `activeCard` or `activeCardId` directly fails `pnpm lint`.

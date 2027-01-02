# Device sync switches

Status: accepted

## Context

A signed-in app syncs four kinds of data to the account:

| Data | Code | Before this change |
| --- | --- | --- |
| Chats | `stores/chat/session-store.ts`, over a WebSocket and an outbox | Always on |
| Providers, with their API keys | `stores/providers/config.ts`, a pull every 5 minutes and a push after each change | Always on |
| Character cards | `stores/modules/airi-card.ts` | Experiment flag, off by default |
| Live2D and VRM models | `stores/display-model-cloud.ts` | Experiment flag, off by default |

The paths are relative to `packages/stage-ui/src`.

The two experiments are ready to release. The user had no way to see or stop the sync of chats and providers.

## Decision

- `stores/sync-preferences.ts` owns the switches. Each switch is off until the user enables it in the local profile.
- The switches belong to the device. They do not follow the account. Each device decides which of its local data leaves the device.
- Account settings and the AIRI Web registration link use the same Sync section. The link opens a separate tab so registration can continue.
- A profile that already belongs to an account keeps its choices. Registration cannot change them.
- Only an explicit choice of `characters` or `settings` enables that category. Earlier switches and experiments covered less data.
- A switch that is off pauses the sync. It deletes no data on the device or in the account. Changes from the device wait and sync when the switch is on again:
  - Chats: the outbox keeps the messages, the tombstones keep the deletions, and `cloudTitlePending` keeps the titles. No WebSocket opens.
  - Providers: a changed provider stays dirty, and a deletion stays in `pendingDeletes`.
  - Character cards and models: the next sync compares the device and the account again.

## One switch for a character

Status: accepted on 2026-12-06. It replaces the switches for chats, character cards, and models.

A character is one whole: its card, its chats, and the models that it shows. A device that syncs a card without its chats shows the character with an empty history on the other device. So these three kinds of data share one switch, `characters`. Memory joins it when memory syncs.

- The two categories are `characters` and `settings`. The settings switch covers provider connections and their API keys.
- When the user changes a switch, the store removes the old keys for that category.
- The rules above for a switch that is off apply unchanged.

## Scope and non-goals

- Out of scope: a switch that follows the account, a deletion of the account copy of one kind of data, and a sync status for each kind of data.
- Out of scope: a sync choice in onboarding. Onboarding gets a new design in separate work.
- Out of scope: the sync of images in chats. Images stay on the device.

## Test plan

- `stores/sync-preferences.test.ts` covers the defaults, explicit choices, unreadable data, and older switches.
- `stores/providers/config.test.ts`: no request while the provider switch is off, and a sync when it is on again.
- The existing card and model sync tests set the new switches.
- The account settings browser test shows the Sync section and saves a switch.

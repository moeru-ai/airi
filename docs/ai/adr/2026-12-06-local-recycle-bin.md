# A deleted character goes to the recycle bin of the device, with its chats and memories

Status: accepted

## Context

The owner decided on 2026-12-06 that a character is one whole. Deleting a character deletes its chats and memories, and restoring it brings them back.

Before this change:

| Data | Where | On deletion of the card |
| --- | --- | --- |
| Card | localStorage `airi-cards`, synchronized as a field-sync document | Removed. The server keeps the content for 30 days, and only a signed-in device with card sync on can restore it |
| Chats | Chat index and session records in IndexedDB, keyed by card id | Unchanged |
| Memory | IndexedDB `airi-memory`, `persona` = card id | Unchanged. Settings lists it under the raw card id |

A device without an account could not restore a card. Usage data showed that users do restore deleted cards, often within minutes of the deletion.

The owner chose a local recycle bin with a 7-day retention for every device, with or without an account. The cloud part of the deletion, and the sync of memory, wait for the sync redesign.

## Decision

- A generic recycle bin keeps deleted items on the device: the IndexedDB store `airi-trash`, one record for each item, keyed by `<kind>/<item id>` (`database/repos/trash.repo.ts`). `types/trash.ts` lists the kinds. Today the only kind is `character`, and its record holds the card.
- `removeCard` writes the card to the recycle bin before it removes it. A card that another device deleted goes there too, when a synchronization run removes it.
- The chats and memories of the card stay in their stores. Lists show the chats of existing cards only, and the memory settings hide the memories of a card in the recycle bin.
- Restore (`restoreCardFromTrash`) puts the card back with the same id. The chats and memories show again. With an account, the next synchronization run uploads the whole card, and the server restores its deleted record.
- A card that comes back through synchronization, because another device restored it, leaves the recycle bin.
- After 7 days the recycle bin deletes the item for good (`useTrashStore().purgeExpired`). For a character, it deletes the chats of the current account with the existing chat deletion, which also deletes their cloud copies, and it deletes the memories. With an account, a card synchronization runs first, so a card that another device restored keeps its chats.
- The chat leader purges at start, and the character settings purge when they open the list.
- The undo of a chat import deletes its characters for good, without the recycle bin. It deletes their chats and memories itself.
- Deleting all data empties the recycle bin.
- The cloud list of deleted cards and the cloud restore are removed from the client. The server keeps its 30-day retention of deleted card content unchanged.

## Scope and non-goals

- Out of scope: deleting or restoring chats on the server when the card is deleted. The cloud copies of the chats stay until the purge. The sync redesign (`agent-docs/handoffs/2026-12-06-sync-redesign.md`) owns this.
- Out of scope: memory sync.
- Out of scope: other kinds in the recycle bin, for example a single chat. A new kind adds its payload to `TrashPayloads`, a restore in `useTrashStore().restore`, and a purge.
- Known limit: a signed-in device purges only the chats of its current account. Chats that the same card has under the local user, from before the sign-in, stay hidden.
- Known limit: a device that stays offline for more than 7 days purges at its next start before it can learn that another device restored the card. The synchronization before the purge fails offline, so its cloud chats are deleted.

## Test plan

- Card store unit tests: a deletion keeps the card in the recycle bin and leaves chats and memories stored. A restore on a device without an account gives back the same id and content. A device without characters activates the restored card. A permanent deletion keeps nothing.
- Recycle bin store tests with plain store factories: listing, restore, purge after 7 days of only the deleted character's chats and memories, no purge before 7 days, synchronization first with an account, and only the current account's chats.
- Card sync browser tests: a card that another device deleted lands in the recycle bin. Its restore activates it and uploads it again, and the server record is no longer deleted.

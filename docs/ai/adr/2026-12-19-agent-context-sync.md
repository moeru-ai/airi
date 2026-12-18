# The agent context is the one synced source of a chat

Status: proposed. The owner set the direction on 2026-12-19: the agent context is the one source that syncs, and the chat messages are built from it. The open decisions are in the last section.

The server side of this design is `server/docs/ai/adr/2026-12-19-agent-context-log.md`. This document changes the chat kind of `2026-12-06-account-sync.md`, section 3. The other kinds of that document stay.

## Context

### What a device stores today

Each fact below was read on `origin/main` at `bef6d82aa`.

- A chat is a list of Chat-shaped UI records (`ChatHistoryItem` of `@proj-airi/core-agent`). The runtime context of each request is built from these records at the storage boundary.
- An assistant record carries the full run in `generationTranscript`, an `AssistantTurn`: its rounds, each tool call with its exact result, model usage, and native provider data (`ProviderContinuation`). It also carries a UI copy of the same run: `slices`, `tool_results`, and `providerTranscript`. So one run is stored in three shapes.
- Compact is a cache of one window (`ConversationCompact` in `stores/chat.ts`). Its summary is not stored. A restart or another device computes it again.
- An interrupted run commits no `AssistantTurn`. The record keeps the visible text with `interrupted: true`.
- Tool, system, and error records stay on the device.

### What syncs today

Phase 1 of the account sync merged on 2026-12-18 (airi#3729, airi#3730). A message travels as plain `content` plus `extra`, a JSON object of at most 64 KB (`libs/chat-sync/sync-projection.ts`):

- `extra` holds the UI copy: slices, tool results, thinking text, citations, the interrupted mark, the proactive mark, and the notice.
- When `extra` is over 64 KB, the client drops the tool results and the slices first. The cards and the tool record of that reply are then gone on each other device.
- `generationTranscript` and the native provider data never sync. Another device continues the chat from the UI copy, without the exact tool results.
- Compact summaries and tool, system, and error records do not sync.

The owner agreed on 2026-12-17 to narrow `extra` to a light summary with a pointer to the agent context before phase 1 merged. Phase 1 merged without that change. So the server now holds messages with full `extra`, and this design must migrate them.

### Why the message is the wrong unit

- The message is a UI projection. A device that receives only the projection cannot rebuild the context. It can only guess it, and the guess loses the tool results.
- One run is one message in the UI and many model calls in the context. Each time the sync carries the UI shape, the size limit cuts the part that the model needs.
- A group chat needs one public timeline and one private context for each character in it. The message shape has no place for the private part.

## Decision

### 1. One context log for each chat

Each chat has one ordered log of **context entries**. The log is the only chat data that a device writes to the account.

- An entry is immutable after it is written. A change to the past is a new entry that names its target (section 5).
- Each entry has an author: a user, a character, or the system. Each entry also has a trigger: a user, a schedule, a recipe, a notice source, or another character that handed the turn over.
- Each entry has a visibility: `public` or `private-to <characterId>`. A public entry is part of the shared timeline. A private entry is part of one character's working context, for example its tool rounds.
- The **context of a character** in a chat is a view: the public entries, the private entries of that character, and its latest Compact checkpoint. There is no separate log for each character. One write order then holds for all characters, and a public entry is stored once.

This refines the drawing of 2026-12-17, which showed one log for each chat and each character. The goal of that drawing stays: each character has its own context and its own Compact point. One log with views reaches the same goal and keeps one order.

### 2. The portable format is the AIRI turn model

Provider formats do not travel. The Chat Completions `Message[]` and the Responses `ItemParam[]` differ, and each provider adds its own fields. AIRI already has a format that is not bound to a provider: `Turn`, `GenerationRound`, `ToolInvocation`, and `InputSegment` of `packages/core-agent/src/messages/types.ts`. The adapters project it to each protocol.

The log stores that model, versioned as `airi-context/1`:

| Entry kind | Payload | Visibility |
| --- | --- | --- |
| `input` | A `UserTurn`: text, images, files, notice source | Public |
| `turn` | An `AssistantTurn` with its rounds. Each round keeps its text, its refusals, its tool references, its model call, and its model decisions. | The text, the cards, the stickers, and the citations are public. The rounds are private to the author character. |
| `tool-result` | Not a kind of its own. A tool invocation and its execution stay inside its round, as today. | Private |
| `compact` | A checkpoint of one character: the summary, the last entry that it covers, and the round and invocation ids that it keeps exact | Private |
| `revise` | A new payload for an earlier entry | The visibility of the target |
| `retract` | The removal of an earlier entry | The visibility of the target |
| `system` | A `SystemTurn` with authority `context` that the app adds to the chat, for example a scene start | Public |

Rules of the format:

- A media payload never sits in an entry. An image, an audio clip, a file, or a large tool output is a **blob**. The entry holds a reference: the blob id, its size, its SHA-256, its media type, and a short text preview.
- The native provider data of a round (`ProviderContinuation`) is a blob too. It keeps its `scope`. A device replays it only when its own scope is equal, as `streamFrom` does today. Another scope uses the portable rounds. Decision 3 at the end asks whether it syncs at all.
- `providerTranscript`, `slices`, and `tool_results` are UI copies. They are not stored in the log. The client builds them from the log.
- A new version of the format adds a new number. A device that reads an entry of a higher version shows its public text and does not use it as context.

### 3. Messages are built from the log

The message list is a projection: a pure function from the public entries of a chat to the records of the chat UI.

- An `input` becomes a user message. A `turn` becomes one assistant message with its text, its cards, its stickers, and its citations. Its tool rounds show as one folded tool record that loads the private entries when the user opens it.
- A card is part of the public payload of a turn. The UI does not parse tool results to find cards. This matches the separate request of 2026-12-19 that a card is a message type and that the UI does not read tool results.
- A `revise` replaces the target in the projection. A `retract` removes it.
- The projection lives in one shared package, so the client and the server build the same messages. The server keeps its `messages` table as a read model of the same function. See the server document, section 3.

Readers of messages and where they read:

| Reader | Reads | Why |
| --- | --- | --- |
| The chat UI on each device | The local projection | It needs no request |
| Server search, chat list previews, unread counts | The server `messages` read model | One row for each message, indexed |
| The admin dashboard | The server `messages` read model | It shows what the user saw, not tool records |
| A bot on the server, for example a Discord or Telegram bridge that runs in the Cloud | The `messages` read model to read, and the context API to write an `input` or a `turn` | A bot writes the same entries as a device |
| The Discord, Telegram, and game scenes of the desktop app today | The local projection | Scene chats stay on the device, as today |

### 4. Large tool output goes to object storage

- An entry holds at most 32 KB of inline JSON. Each inline tool output segment holds at most 8 KB of text. A larger segment becomes a blob with a text preview of the first 2 KB.
- Each image, audio clip, and file of an entry is always a blob, never inline base64.
- Blobs use the account file directory and its upload sessions (`server/docs/ai/adr/2026-12-18-account-documents-and-files.md`) with a new kind, `agent-context`. Bytes never pass through the API.
- A device downloads a blob only when it needs it: when the user opens the tool record, or when a request includes the round and Compact has not summarized it.
- The limits are server config entries, not code constants. The server document names them.

### 5. Edits, deletion, and regeneration

- An edit of a user message writes `revise`. A regenerated reply writes `retract` for the old turn and a new `turn`.
- A deletion writes `retract`. The server then removes the content of the target and its blobs. The log keeps the place and the ids. The user expects deleted text to be gone, so a retract does not keep the old payload.
- A local tool-result edit (the existing rerun of a tool call) writes `revise` for the turn. The native data of that round and of later rounds stops being valid, as today.

### 6. Privacy: what each tool lets out

Each tool declares the sync class of its output in its definition. The class is typed metadata of the tool. The client never scans output text for paths or secrets to decide.

| Class | The log gets | Default for |
| --- | --- | --- |
| `full` | The call and its full result | Web search, memory tools, cards, recipes, MCP tools that a user adds |
| `receipt` | The call, its status, and its text receipt. Images, raw output, and files stay on the device as a local blob. | Computer Use, the desktop terminal, local file tools, screen capture |
| `device` | The call name and its status only | Tools that read voiceprints or local credentials |

- The text receipt is the result that core-agent already keeps exact through Compact: the status, the exit code, and the short text that the tool returns for the model. The tool owns its receipt, so it decides what leaves the device.
- Another device that continues the chat sees the receipt. The round tells the model that the full result stays on the device that ran it.
- A Compact summary of a character is synced only when no entry that it covers holds `receipt` or `device` content. Otherwise it stays on the device, because the summary can quote content that never left the device.
- Local paths in the arguments of a `receipt` tool stay in the call. The tool can choose to put a relative path in its receipt. No code rewrites paths by pattern.

Rejected: end-to-end encryption of the whole log. The server then cannot build the message read model, search, or admin views, and a bot cannot read the chat. Provider keys stay encrypted as today.

### 7. Compact and interrupted replies

- A Compact summary becomes a `compact` entry of its character. It is a cache with an owner. A device can ignore it and compute its own.
- A checkpoint stops being valid when a later `revise` or `retract` targets an entry that it covers. The device then computes a new one.
- An interrupted run writes a `turn` with `status: 'interrupted'`. It keeps the settled rounds and the visible text. A tool call without a result becomes `cancelled`. Retry writes `retract` for it and a new `turn`. This needs `AssistantTurn.status` to accept `interrupted`, a change in core-agent.

### 8. Migration of existing chats

- **On a device.** A record with `generationTranscript` becomes a `turn` without loss. A record without it, for example an imported chat or a message from the cloud, becomes a `turn` from its slices and tool results, without `modelCall`. Core-agent already reads imported history without model calls. A user record becomes an `input`.
- **On the account.** The server converts the existing `messages` and their `extra` into entries once for each account, lazily, at the first read of the context feed. The account feed already backfills this way.
- **Ids.** An entry from a message keeps the message id. A device and the server that convert the same message reach the same id, so the log stores it once.
- **Old clients.** A write of a released client through `chat:send` or `POST /api/v1/chats/batch` becomes entries on the server, through the same conversion. The removal condition is the one of the account feed: under 1 % of sync requests from old clients for two weeks.
- The local Chat-shaped records stay as the local cache of the projection until phase 4. Phase 4 removes `extra` and the three UI copies.

### 9. What stays on the device

- Hidden task chats, recipe background chats, and scene chats, as today.
- Error records. An error is a state of one device. The log records an interrupted turn, not the error text.
- Recorded audio of a voice turn. The transcript syncs as the `input`.

## Phases

| Phase | The user gets | Work |
| --- | --- | --- |
| 1. Context log | A chat continues on another device with the same tool results. Cards and tool records no longer vanish on a new device. Long tool output no longer cuts a reply. | Server: entries, blobs, the message read model, conversion of old messages. Client: the chat kind writes and reads entries. The projection replaces `extra`. Tool sync classes. |
| 2. Compact and interruptions | A long chat continues on another device without a new Compact. An interrupted reply shows on each device and can be retried there. | `compact` entries, the `interrupted` status, native provider data as a blob if the owner agrees |
| 3. Group chat base | Nothing visible until the group chat product starts. The data already has the views for it. | Private views for each character, the trigger field in use, members with their own read and pin state |
| 4. Cleanup | Nothing visible | Remove `extra`, the UI copies, and the conversion of old client writes |

Each phase is one pull request with the server and the client, behind the flag `agent-context-sync`.

## Scope and non-goals

- In scope: the log, the format, the projection, blobs, privacy classes, Compact, interruptions, and migration.
- Not in scope: how a group chat picks who speaks, and the group chat UI.
- Not in scope: memory. Memory keeps its own sync.
- Not in scope: realtime voice sessions. A voice turn writes the same `input` and `turn` after it settles.

## Test plan

- The projection: the same log gives the same messages on the client and the server. A `revise` and a `retract` change the projection. A card shows from the public payload without a tool result.
- Conversion: a record with `generationTranscript`, a record with only slices, and an imported record each become entries. Converting the same message twice gives one entry.
- Privacy: a `receipt` tool syncs no image and no raw output. A Compact over a `receipt` entry stays on the device.
- Size: an output over 8 KB becomes a blob with a preview. An entry over 32 KB is refused before upload.
- Continuation: a chat with tool rounds continues on a second profile, and the request of the second device holds the same tool results as the first.
- Two browser profiles of one account against the local backend: a tool card, a deletion, an edit, and an interrupted reply reach the second profile.

## Decisions for the owner

1. **Privacy default.** Computer Use, the terminal, and local file tools sync a text receipt only. Their images and raw output stay on the device. Recommended: yes.
2. **No end-to-end encryption of chats.** The server can read chat content, so it can build messages, search, admin views, and bots. Recommended: yes, and say it in the privacy policy.
3. **Native provider data.** Sync it as a blob, so that a reasoning model on the same provider continues with its own hidden state on another device. Recommended: yes, in phase 2.
4. **Old chats migrate without a prompt.** The server converts the messages that the account holds, and each device converts what it has. Recommended: yes.
5. **Phase 1 first, before the settings and group chat work that touches chats.** Recommended: yes.

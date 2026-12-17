# Migrate chats, memory, and a character from other AI apps

Status: proposed

## Context

A user who moves to AIRI has a chat history, and facts that another assistant learned, in ChatGPT or Claude. The user wants to continue those chats in AIRI.

The data page imports only the AIRI chat file (`chat-sessions-index:v1`). That import replaces every chat on the device, so it cannot add chats from another app.

`docs/ai/adr/2026-10-09-character-as-chat-member.md` makes a character a member of each chat. A chat from another app has no character.

Gemini has this function since March 2026, in two parts. The user pastes a prompt into the other app and pastes the reply into Gemini. The user also uploads the export `.zip` of the other app. Imported chats show in the normal chat list, and the user can delete all chats of one upload.

Facts that limit the design:

- A signed-in device creates a cloud chat for each new session, and it queues each message for upload (`reconcileCloudSessions`). A history of some thousand chats starts some thousand requests.
- `createSession` keeps the messages of the new session in memory, and the session store sends its state to every window. A loop of `createSession` for a whole history holds every message in memory.
- The session list reads only the metadata of a session. `loadSession` reads the messages from the device when the user opens the chat.
- Long-term memory holds entries of one character, and general entries that every character reads (`stores/memory.ts`).
- `decodeZipFile` reads the whole `.zip` into memory with JSZip.
- The ChatGPT export tags a chat with the id of its custom GPT or project (`gizmo_id`). The export has no name and no instructions for that id.
- The Claude export has the name, the instructions, and the memory of each project. It does not tell which chat belongs to which project.
- Google has no export of Gemini chats that keeps the chats whole.

The export formats have no official schema. This design takes the fields from the importer of LibreChat (MIT) and from the provider pages of portable-ai-memory.org. No real export file verified them.

## Decision

### One package reads the files of other apps

`packages/chat-importers` reads an export and returns one neutral shape: chats, groups, and memory text. It has no Vue, no Pinia, and no AIRI storage type.

- One module for each source finds its own files and reads them. Supported sources are ChatGPT, Claude, DeepSeek, Grok, and SillyTavern (`.jsonl`, which also covers Character.AI exports converted to SillyTavern format).
- The caller gives the list of file paths and a function that reads one file as text. The package does not open a `.zip`.
- The package finds the source from the content of the files. The user does not select a source.
- The package also holds the prompt for the other app, and the function that reads the reply.

### What an import keeps

- Text of the user and of the assistant, with the time of each message.
- The thinking text of Claude, DeepSeek (`THINK` fragments), Grok (`thinking_trace`), and SillyTavern (`extra.reasoning`), as the reasoning of the reply.
- The title and the times of each chat.
- From a branched chat (ChatGPT `current_node`, DeepSeek `mapping`, or Grok `parent_response_id`), the active or newest branch.

An import does not keep images, files, tool calls, system messages, or other branches. The preview shows how many chats have no text and are left out.

### Imported chats are normal chats of one character

- An imported chat is a session of a character. The user continues it like each other chat.
- The session metadata records the source and the import (`imported`). The chat list can show this later.
- An imported chat keeps the times of the other app, so the list sorts it by its real last message.
- An import does not change the selected chat or the index session of a character.

### An import can create characters

- By default, an import creates one character with the name of the source, for example "ChatGPT". The user can select a character that exists.
- When the reply to the prompt describes the assistant, that text becomes the persona of the new character.
- Each Claude project can become a character with the name, the instructions, and the memory of the project. Its chats go to the main character, because the export does not link them.
- Each group of ChatGPT chats with one custom GPT or project can become a character. The export gives no name, so the user gets a numbered name. By default these chats go to the main character.
- A new character has no display model and no voice of its own. It uses the defaults.

### Memory comes from a prompt or from the file

- The settings page shows a prompt. The user pastes it into the other app and pastes the reply into AIRI.
- The prompt follows the import prompt of Gemini. It asks for five categories of facts about the user: demographics, interests, relationships, dated events, and instructions.
- Each fact has the words of the user as evidence, with a date. The prompt asks for stable facts only.
- The prompt also asks for a description of the assistant, and for a last line that names the source.
- The prompt has an English and a Chinese text. The language of the interface selects one.
- The device splits the reply line by line, without a model call. The preview groups the facts by category. The user removes one fact or one category before the import.
- When a chat model is set, that model then checks the split. This replaces the first decision, that the import makes no model call. A reply in an unexpected layout gave list items, headings, and closing sentences as facts, and a rule for each layout does not end.
- The model does not write the facts again. It names the facts that need a change: fragments to join, a half sentence to complete, a line that is no fact to remove. Every other fact keeps its exact words, so a mistake of the model cannot lose it.
- The preview tells how many places the model repaired. The user can show the facts without the repairs. Without a chat model, or when the requests fail, the preview shows the split.
- The model reads the facts in requests of some dozen facts, so a long reply fits a small context window.
- Facts about the user become general memory entries. The fact is the index line, and the evidence is the body. A fact without evidence repeats in the body, because an entry needs one, and the memory list shows such an entry one time. Every character reads them.
- The memory text of a Claude export becomes one general entry. The memory of a project becomes an entry of the character of that project.

### Imported chats stay on the device

`staysLocal` returns true for an imported session, so it does not reach the cloud. The characters and the memory entries of an import follow their normal rules.

### The session store writes a batch

A new leader action, `addImportedSessions`, writes the records of some sessions and their metadata. It does not put the messages in memory, and it saves the index one time for each call. The import calls it with groups of 50 chats.

### One import is one batch

- The device keeps a list of imports: the source, the file name, the time, and the ids of the characters and memory entries that the import created.
- The user can delete one import. This deletes its chats and its memory entries.
- It also deletes a character that the import created, if no other chat of that character remains.

### The entry

The function is a settings page, `/settings/data/migrate`. The chat section of the data page links to it. The page is in `packages/stage-pages`, so web, desktop, and phone get it.

### Rollout

The Cloud feature flag `chat-migration` gates the entry and the page. It is off until Cloud grants it to an account or to everyone. No real export file verified the readers, so the first accounts verify them.

### Limits

- A file larger than 512 MB is refused with a message. JSZip holds the whole file in memory.

## Not decided

- Synchronization of imported chats with the account. It needs a batch endpoint and the original message times.
- A streaming reader for large `.zip` files. A new library needs a choice of the user.
- Gemini as a source. It waits for a real export file.
- A mark for imported chats in the chat list.

## Non-goals

- Images and files of imported chats.
- A model call that summarizes imported chats into memory.
- A new kind of contact. A contact is a character.

## Consequences

- A reply in an imported chat that the other assistant wrote shows as a reply of the AIRI character.
- The character continues with its own persona and chat model, not with those of the other app.
- A second device of the same account does not show imported chats.
- When a source changes its export format, only its module in `packages/chat-importers` changes.

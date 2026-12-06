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

- One module for each source finds its own files and reads them. The first sources are ChatGPT and Claude.
- The caller gives the list of file paths and a function that reads one file as text. The package does not open a `.zip`.
- The package finds the source from the content of the files. The user does not select a source.
- The package also holds the prompt for the other app, and the function that reads the reply.

### What an import keeps

- Text of the user and of the assistant, with the time of each message.
- The thinking text of Claude, as the reasoning of the reply.
- The title and the times of each chat.
- From a ChatGPT chat with branches, the branch that the export marks as current (`current_node`).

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
- The device splits the reply without a model call. The preview groups the facts by category. The user removes one fact or one category before the import.
- Facts about the user become general memory entries. The fact is the index line, and the evidence is the body. A fact without evidence repeats in the body, because an entry needs one, and the memory list shows such an entry one time. Every character reads them.
- The memory text of a Claude export becomes one general entry. The memory of a project becomes an entry of the character of that project.

### Imported chats sync through a batch route

- A signed-in device with chat sync on sends the imported sessions to `POST /api/v1/chats/batch`, with the time of each chat and of each message. `server/docs/ai/adr/2026-12-06-chat-batch-write.md` describes the route.
- The device splits an import into requests of at most 50 chats, 5000 messages, and 600 KB.
- A session that the server stored gets its cloud chat id and the highest `seq` of the server. From then on it syncs like each other session: new messages, a new title, and its deletion.
- A session that is not stored stays on the device (`staysLocal`). The normal sync does not take it, because that path stamps each message with the upload time. Each reconcile tries the upload again.
- An anonymous device, and a device with chat sync off, keep imported sessions local.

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
- A second device of the same account shows imported chats after the upload, with their original times. It does not show the thinking text of a reply, and it does not know that a chat came from an import.
- When a source changes its export format, only its module in `packages/chat-importers` changes.

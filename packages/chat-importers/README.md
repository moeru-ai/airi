# `@proj-airi/chat-importers`

This package reads the chat export of another AI app and returns one neutral shape: chats, groups, and memory text. It also holds the prompt that asks another app what it knows about the user.

The design is in `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`.

## Sources

| Source | Files | Result |
| --- | --- | --- |
| ChatGPT | `conversations.json`, or `conversations-000.json` and more | Chats. A group for each custom GPT or project id. |
| Claude | `conversations.json`, `projects.json` or `projects/*.json`, `memories.json` | Chats. A group for each project, with its instructions and memory. The general memory. |

The result keeps the text and the time of each message, and the thinking text of the assistant. It does not keep images, files, tool calls, or branches that the user left.

OpenAI and Anthropic publish no schema for these files. Each reader names its field sources in a comment.

## Use this package

```ts
import { parseProfileReply, profilePrompt, readExport } from '@proj-airi/chat-importers'

const result = await readExport({
  paths: archive.paths,
  readText: async path => new TextDecoder().decode(await archive.read(path)),
})
// result.source === 'chatgpt' | 'claude'

const { facts, persona } = parseProfileReply(replyOfTheOtherApp)
```

`readExport` throws `UnknownExportError` when no reader knows the files.

To add a source, add a module in `src/sources` that resolves to `undefined` for the files of other apps. Then add it to `readers` in `src/index.ts`.

## Do not use this package

- Do not open a `.zip` here. The caller owns the archive and gives the paths and a read function.
- Do not add Vue state, Pinia stores, or AIRI storage types. `packages/stage-ui` converts the result to sessions, characters, and memory entries.
- Do not use it for the AIRI chat file. `packages/stage-ui/src/services/data-transfer/chat-sessions.ts` reads that file.

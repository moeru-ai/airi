# Bubble cards: draw the content of chat bubbles by kind

Status: proposed

## Context

A chat bubble shows text and other content: images, stickers, cards, questions, approvals, and citations. Each kind of content has its own path into the bubble.

- `assistant-item.vue` selects `ChatSticker` and `ChatReplyCard` with `v-if` branches by slice type. It shows `ChatReplyChoices` at the end of the reply.
- `user-item.vue` draws the images of a sent message with a plain `<img>`. It does not show a `file` part.
- Tool calls have two registries by tool name: `toolCallWidgets` and `toolCallRenderers`. An app passes them through props, from its `InteractiveArea.vue` to `ChatHistory` and `ChatAssistantItem`.
- The bubble merges the built-in widgets and the widgets of the app with an object spread. A widget of the app replaces a built-in widget with the same name, and nothing reports it.
- The image of an image journal call shows through the `reply` view of its widget, `tool-call-screenshot.vue`. A click opens the image viewer. An image that the owner sends opens no viewer.
- The image viewer, `JournalPreviewModal`, is mounted only in the `InteractiveArea.vue` of the desktop apps.

A tool can already add content to a reply. `ToolContent.contentOf(args, result)` returns slices when the call ends, and `toolContents` in `stores/chat.ts` maps a tool name to it. The card tool and the question tool use it. The content replaces the call, so the reply keeps no call slice for it. The kinds are a closed union, `ChatSlicesToolContent = ChatSlicesCard | ChatSlicesChoices`.

A card or a question of a reply acts with `useReplyActions`. It sends a message of the owner. It locks after the owner writes after the reply, in an archived chat, and while a send runs.

Copy and cloud sync turn a reply into text with their own branches by slice type: `getChatHistoryItemCopyText` and `extractMessageText`. A card slice keeps `text` for them. Search, session summaries, and the reading time of the message feed also read `extractMessageText`.

A recipe gives the conversation its steps. The model can propose a recipe, and the owner approves it once (`approved`). A recipe holds text only. It has no code and no view of its own.

A board game in the chat, for example gomoku, needs three things: a view that the owner presses, rules that check each move, and a state that lasts for the whole game.

The extension host loads and reloads extensions at runtime. It withdraws the registrations of a session when the extension stops. `ToolRegistryRecord` keeps the owner of each tool for this. `plugin-sdk` has a web runtime and an Electron runtime. Today only the desktop apps use it. An extension cannot add content to a chat.

## Decision

### Every part of a bubble has a kind, data, and text

The bubble shows parts. A part has three fields:

- `kind`: the name of the content, for example `image` or `sticker`. The card table uses it to find the card.
- `data`: JSON. The card of the kind owns its shape.
- `text`: the content as plain text, for a part that no card draws, and for copy and cloud sync of new parts.

Text, tool calls, approval cards, and citations stay in the core.

### New content is stored as a part slice

A new slice type holds content that a tool or an extension adds:

```ts
interface ChatSlicesPart {
  type: 'part'
  kind: string
  data: unknown
  text: string
}
```

The producer writes `text` when it stores the part. After an extension stops, or on a device without the extension, the stored text is the only form of the part.

The stored shapes of today stay as they are. Sticker, card, and choices slices keep their types. The content parts of a sent message keep the xsAI shapes, because the model receives them. No record is migrated.

### The core reads stored content as parts

The core has one fixed read table:

| Stored | `kind` | `data` |
| --- | --- | --- |
| `image_url` part of a sent message, or the preview of a synced image | `image` | `{ src, thumbnail }` |
| `file` part of a sent message | `file` | `{ name, src }` |
| `sticker` slice | `sticker` | `{ stickerId }` |
| `card` slice | `card` | `{ program, text }` |
| `choices` slice | `choices` | `{ questions, answers }` |
| `part` slice | `slice.kind` | `slice.data` |

- A sent message keeps its layout. Its images and files wrap in one row, and recordings keep their player in `user-item.vue`.
- The questions of a reply stay at the end of the reply, because the answers close it.

### Copy and cloud sync read the text of new parts

`getChatHistoryItemCopyText` and `extractMessageText` add the `text` of each `part` slice as a paragraph. The kinds of today keep their rules. A sticker and the images of a sent message add no text, and sent images sync as attachments.

### Tools add parts in two ways

- `toolContents` maps a tool name to a `ToolContent`. Its content replaces the call. `kind` becomes an open string, and `contentOf` returns `ChatSlicesToolContent[]`, which now includes `ChatSlicesPart`.
- A tool call widget can return a part for the reply with `reply`. The call keeps its row in the tool call group, and the reply shows the part under the group. The image journal uses it, so its row keeps the prompt, the mode, and the run again action.

An extension tool runs in the extension host, so it returns its parts as data with its result. The host bridge removes the parts from the result before the model reads it, and gives the chat runtime a `ToolContent` that reads them.

### The card table names who draws a kind

```ts
interface BubblePartPlace {
  messageId?: string
  occurrence: number
}

type BubbleCardOwner = { type: 'official' } | { type: 'extension', id: string } | { type: 'recipe', id: string }

interface BubbleCard<TData> {
  kind: string
  replaces?: true
  schema: GenericSchema<unknown, TData>
  component: Component<{ data: TData, place: BubblePartPlace }>
  owner?: BubbleCardOwner
  example?: { data: TData, text: string }
}

class BubbleCards {
  use: (card: BubbleCardEntry) => () => void
  cardOf: (kind: string) => BubbleCardEntry | undefined
  kinds: () => BubbleCardKind[]
}
```

- `defineBubbleCard` turns a card into an entry that keeps its schema and its component together. One table holds the cards of every data shape.
- `use` registers a card and returns the function that withdraws it.
- A kind has one card that draws. If the kind already has a card, `use` refuses a card without `replaces: true`.
- A card with `replaces: true` takes over the kind. When it is withdrawn, the card under it draws again.
- The chat creates one table, `chatBubbleCards`, and registers the official cards: `image`, `sticker`, `card`, and `choices`.
- `owner` names the registration that brings a card. `kinds` lists each kind with the card that draws it and the cards that it took over.
- `example` is a part that shows how a card draws.

### Settings show the cards and the extensions

The Chat Extensions module in Settings > Modules shows one tile for each kind: its card, its owner, and an example. The tiles of reply cards and questions link to the Tool Cards module, which turns them on. On desktop, the module also lists the extensions, turns them on and off, and imports an extension folder. The import review is the same as the one of the developer settings. The Cloud feature flag `chat-extensions` gates the module.

### A card acts through the chat

A card gets `data` that passed its schema, and `place`:

- `messageId`: the message that holds the part. A reply that streams now has none.
- `occurrence`: the position of the part among the parts of its kind in the message.

The actions of a card are the public contract of a card. Every view gets the same three:

- `locked`: true after the owner writes after the reply, in an archived chat, and while a send runs. A locked card turns its actions off.
- `send(text)`: sends a message of the owner in the chat of the reply.
- `update(data, text)`: replaces the data and the text of the `part` slice.

An official card gets these actions from `useReplyActions` and the session store. For example, the questions card stores the answers with `messageId` and `occurrence`, then sends them. A card script returns them as effects.

### A part that no card draws shows its text

The core shows `text` in three cases:

- The card table has no card for the kind.
- The data of the part fails the schema of the card, for example a part from an older version of an extension.
- A card script returns no tree.

### The image card owns the image viewer

The `image` card draws every image of a bubble: a sent image, its preview while it loads, and an image that a tool made. A click opens the image viewer. `ChatHistory` mounts the viewer, so every app gets it.

### A part is data, and code runs in cards and tools

A part never runs code. Code runs in two places:

- A card draws a part. An official card is a Vue component that ships with the app. Only a component has a valibot schema. A recipe or an extension gives a card script, as data.
- A tool produces parts. The tool of a recipe runs in QuickJS. The tool of an extension runs in the extension host.

### QuickJS runs the code of recipes and extension cards

- The runtime is `quickjs-emscripten`. QuickJS compiles to WebAssembly, so the same code runs on web, desktop, and phone.
- The code can call only the functions that the host injects.
- The host creates a runtime when it registers the code, and disposes the runtime when it withdraws the code.

### A card script draws a tree and answers events

```ts
// A module that runs in QuickJS.
export function view(data: unknown): string | undefined
export function on(event: CardEvent, data: unknown): CardEffect | undefined

interface CardEvent { name: string, value?: unknown }
type CardEffect = { send: string } | { update: { data: unknown, text: string } }
```

- `view` returns a card program. It uses the parts of `libs/cards/catalog.ts` in the card language of reply cards. The host draws the program with its own components.
- Some parts name an event: a board of cells that the owner presses, and a button. When the owner uses one, the host calls `on` with the event.
- `on` checks the event against the data and returns an effect. The host applies the effect with the actions of the part.
- A locked card takes no events.
- The state of a card is its `data`. A script keeps nothing between calls, so a card draws the same after a reload and in an old message.
- If `view` returns no program, or the program has problems, the core shows `text`.

The catalog gets the parts that name an event: a board of cells and a button. Only a card script can use them, so the prompt of the model does not list them.

### A recipe can carry code and cards

- A recipe can carry a module for QuickJS with its tools and its card scripts. The model writes the module with the recipe. The owner approves the recipe once.
- A tool of the recipe returns a result for the model and parts for the reply. The model reads only the result.
- When the recipe is enabled, the host registers its tools and its cards. When the recipe is disabled or deleted, the host withdraws them. Its parts stay in the history and show their text.

### Example: gomoku in the chat

1. The owner asks to play gomoku. The model calls the start tool of a gomoku recipe. The tool returns a part with the board in `data`, and the board as text.
2. The card script draws the board. The owner presses a cell. `on` checks the move and returns `send` with the move as text, for example "H8".
3. The board of that reply locks, because the owner wrote after it.
4. The model calls the move tool with the move of the owner and its own move. The tool checks both moves and returns a new board part in the new reply.
5. When five stones in a row end the game, the tool says so in its result and on the board.

The history keeps the board of every turn. Each board copies and syncs as its text.

### Kind names

- An official kind has no prefix, for example `image`.
- An extension prefixes its own kinds with its extension id, for example `example-dice/roll`.
- A recipe prefixes its own kinds with `recipe/` and its recipe id.
- An extension or a recipe can take over an official kind only with `replaces: true`.

### Extensions register contents and cards together

A Kit of the extension host lets an extension register its tool contents and its cards in its setup. An extension registers a card as data: its kind, `replaces`, and the asset of its card script. The host records the owner of each registration. If one registration fails, the host withdraws every registration of that setup. When the extension stops, the host withdraws all of them. The parts that the extension stored stay in the history and show their text.

## Non-goals

- A migration of stored messages.
- Ranks or priority numbers for cards. A kind has one card that draws.
- MCP Apps. Its interface talks to its host in both directions, and its host needs its own ADR.

## Consequences

- A new kind of content needs a part and a card. The bubble components do not change.
- A sent image and an image journal image draw with the same `image` card, and both open the viewer on every platform.
- A `file` part of a sent message shows its file name.
- Copy and cloud sync of today's kinds do not change. A new part copies and syncs as its text.
- An extension card draws and acts in the bubble like an official card.
- A recipe that the model writes can bring a game or a tool with its own view into the chat.
- An extension that stops leaves readable text in the history.
- The tool call widgets stay for the unfolded rows of a call.

## First step

1. Add `ChatSlicesPart` to `packages/core-agent`, and open `ToolContent.kind` to a string.
2. Add `BubbleCards` to `packages/stage-ui/src/libs/bubble-cards`, and the official cards and the read table to the chat.
3. Draw stickers, cards, questions, and parts of `assistant-item.vue` through the card table. Questions stay at the end.
4. Draw the images and files of `user-item.vue` through the card table, in the layout of today.
5. Let a tool call widget return a part with `reply`, and give the image journal widget an `image` part.
6. Mount the image viewer in `ChatHistory`.
7. Add the text of `part` slices to copy and cloud sync.

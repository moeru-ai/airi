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

The model reads the history through `buildContext` in `chat-orchestrator-runtime.ts`. A reply joins the context as its `generationTranscript`, the turn that the model generated. The slices of a reply never reach the model.

A recipe gives the conversation its steps. The model can propose a recipe. The proposal shows as an approval card in the chat and as a row in Settings, and the owner approves it once (`approved`). A recipe can run in the background, in its own session, and bring its result back. A recipe holds text only. It has no code and no view of its own.

The settings of chat content sit in three places. Recipes are under Memory. The switches of reply cards and questions are in the Tool Cards module, with the templates of tool result cards. The Chat Extensions module shows the kinds and the extensions.

The extension host loads and reloads extensions at runtime. It withdraws the registrations of a session when the extension stops. `ToolRegistryRecord` keeps the owner of each tool for this. `plugin-sdk` has a web runtime and an Electron runtime. Today only the desktop apps use it. An extension cannot add content to a chat.

## Decision

### Every part of a bubble has an id, a kind, data, state, and text

The bubble shows parts. Text, tool calls, approval cards, and citations stay in the core. A new slice type holds the content that a tool, a recipe, or an extension adds:

```ts
interface ChatSlicesPart {
  type: 'part'
  id: string
  kind: string
  data: unknown
  state?: unknown
  text: string
}
```

- `id`: the producer gives each part an id when it makes the part. The id stays the same while the reply streams and after the reply is stored.
- `kind`: the name of the content, for example `image`. The card table uses it to find the card.
- `data`: what the producer made, as JSON. The card of the kind owns its shape. Nothing writes `data` after the part is stored.
- `state`: what the card writes back, for example the moves of a game or the checked items of a list. A part without `state` shows its `data` as it was made.
- `text`: the content as plain text. The card writes it again with each `state`.

A place names one part: the session, the message, and the id of the part.

### Text is public, and data and state stay on the device

`text` goes everywhere that needs words: copy, cloud sync, search, session summaries, notifications, the fallback of the bubble, and the model. `data` and `state` stay on the device, and the model never reads them. A secret lives in `data` or `state` and never in `text`. Examples are the answer of a guessing game and a gift that waits for a date.

A part that a card has changed syncs as its `text`. Another device shows the text of the change.

### The stored shapes of today read as parts

The stored shapes of today stay as they are, and no record is migrated. The core has one fixed read table:

| Stored | `kind` | `data` | `state` | `id` |
| --- | --- | --- | --- | --- |
| `image_url` part of a sent message, or the preview of a synced image | `image` | `{ src, thumbnail }` | none | `image:<index>` |
| `file` part of a sent message | `file` | `{ name, src }` | none | `content:<index>` |
| `sticker` slice | `sticker` | `{ stickerId }` | none | `slice:<index>` |
| `card` slice | `card` | `{ program, text }` | none | `slice:<index>` |
| `choices` slice | `choices` | `{ questions }` | `answers` | `slice:<index>` |
| `part` slice | `slice.kind` | `slice.data` | `slice.state` | `slice.id` |

A stored message never changes its slices in place, so an id from a position stays the same. The images of a sent message count among its images, because a synced message holds only their previews. The store writes the `state` of a `choices` part to `answers`.

- A sent message keeps its layout. Its images and files wrap in one row, and recordings keep their player in `user-item.vue`.

### The model reads the parts that the owner changed

When the owner changes a part, the next message of the owner tells the model. `buildContext` adds a note at the start of the next owner turn. The note names the kind of each changed part of the reply before it, and gives its current `text`. A part that nobody changed adds nothing, because the result of its tool already holds what the model made.

### Messages carry no side effects of parts

A part never acts outside its own `state`. A side effect is a call of a tool, and it goes through the approval of tools. Examples are an alarm, an order, and a message to another person.

- To regenerate a reply makes a new reply with new parts.
- To edit or delete a message removes its parts with it.
- A branch copies the parts of each message with their `state`.

### Copy and cloud sync read the text of parts

`getChatHistoryItemCopyText` and `extractMessageText` add the `text` of each `part` slice as a paragraph. The kinds of today keep their rules. A sticker and the images of a sent message add no text, and sent images sync as attachments.

### Tools add parts in two ways

- `toolContents` maps a tool name to a `ToolContent`. Its content replaces the call. `kind` is an open string, and `contentOf` returns `ChatSlicesToolContent[]`, which includes `ChatSlicesPart`. A recipe and an extension register their tool contents in the same table.
- A tool call widget can return a part for the reply with `reply`. The call keeps its row in the tool call group, and the reply shows the part under the group. The image journal uses it, so its row keeps the prompt, the mode, and the run again action.

`contentOf` checks each part against the schema of its card. A part that fails goes back to the model as the error of the call, so the model can fix it in the same turn.

An extension tool runs in the extension host, so it returns its parts as data with its result. The host bridge removes the parts from the result before the model reads it, and gives the chat runtime a `ToolContent` that reads them.

### The card table names who draws a kind

```ts
type BubbleCardOwner = { type: 'official' } | { type: 'extension', id: string } | { type: 'recipe', id: string }

interface BubbleCard<TData> {
  kind: string
  replaces?: true
  schema: GenericSchema<unknown, TData>
  component: Component<{ data: TData, state: unknown }>
  owner?: BubbleCardOwner
  example?: { data: TData, text: string }
  pending?: string
  pendingKey?: string
  last?: true
}

class BubbleCards {
  use: (card: BubbleCardEntry) => () => void
  stackOf: (kind: string) => readonly BubbleCardEntry[]
  kinds: () => BubbleCardKind[]
}
```

- `defineBubbleCard` turns a card into an entry that keeps its schema and its component together. One table holds the cards of every data shape.
- `use` registers a card and returns the function that withdraws it.
- If the kind already has a card, `use` refuses a card without `replaces: true`. A card with `replaces: true` goes on top of the stack of its kind.
- The chat creates one table, `chatBubbleCards`, and registers the official cards: `image`, `sticker`, `card`, and `choices`.
- `owner` names the registration that brings a card. The table records it, so an extension cannot show as official or as another owner. `kinds` lists each kind with its stack.
- `example` is a part that shows how a card draws.
- `pending` is the text that the bubble shows while the tool of the kind runs. An official card gives it as `pendingKey`, a key of the translations. `last` puts the parts of the kind at the end of the reply. The questions card sets it, because the answers close the reply. The core has no branch by the name of a kind.

### A part falls through the stack

The bubble asks the cards of the kind from the top of the stack down. The first card that draws the part wins. A card does not draw a part in three cases:

- The data of the part fails the schema of the card, for example a part from an older version of an extension.
- A card script returns no program, or a program with problems.
- The component of the card throws while it draws.

When no card draws the part, the bubble shows its `text`.

A version of data, when a producer needs one, is a field of `data`. A card that cannot read it lets the part fall to the next card.

### Every card acts through one context

The bubble gives each card the same context. An official card has no other way into the chat.

```ts
interface BubbleCardContext {
  place: { sessionId: string, messageId?: string, partId: string }
  locked: Readonly<Ref<boolean>>
  send: (text: string) => Promise<boolean>
  update: (state: unknown, text: string) => Promise<void>
  asset: (reference: string) => string | undefined
}
```

- `locked` is true after the owner writes after the reply, in an archived chat, and while a send runs. A locked card turns its actions off. A card in Settings is always locked.
- `send` sends a message of the owner in the session of the part.
- `update` stores the `state` and the `text` of the part. While the reply streams, the part keeps the new state in memory, and the store writes it when the reply is stored.
- `asset` turns a reference to a file of this device into a URL. It reads reactive state, so a card draws again when the file arrives. The `image` card uses it, so it reads no store of its own.

### A reference names a file of this device

A part refers to a file that only this device holds with a reference: a prefix, a colon, and an id, for example `gallery:<entryId>`. Each prefix has one resolver. The chat registers `gallery`, the images of the background store. An extension or a recipe registers its own. A part never stores a URL of a blob, because the URL dies with the page.

### A part that no card draws shows its text

The core shows `text` when the stack of the kind is empty, and when no card of the stack draws the part.

### The image card owns the image viewer

The `image` card draws every image of a bubble: a sent image, its preview while it loads, and an image that a tool made. A click opens the image viewer. `ChatHistory` mounts the viewer, so every app gets it.

### A part is data, and code runs in cards and tools

A part never runs code. Code runs in two places:

- A card draws a part. An official card is a Vue component that ships with the app. Only a component has a valibot schema. A recipe or an extension gives a card script, as data.
- A tool produces parts. The tool of a recipe runs in QuickJS. The tool of an extension runs in the extension host.

### QuickJS runs the code of recipes and extension cards

- The runtime is `quickjs-emscripten`. QuickJS compiles to WebAssembly, so the same code runs on web, desktop, and phone.
- The host creates a runtime when it registers the code, and disposes the runtime when it withdraws the code.
- A call into a script stops after 100 ms, and a runtime holds at most 32 MB.

### A card holds no permission

A card script gets no function from the host. It cannot reach the network, the files of the owner, the computer, or the model.

- The tools of the session do that work. The file tools and Computer Use ask the owner with their own approvals, as they do today.
- A tool hands its result to a card as the data of a part. A file goes in as a reference.
- So a recipe, its preview, and its edits never ask for a permission of their own.

### One part shows a file of any type

The catalog has one part for a file: it takes a reference and a name. The app picks the view by the type of the file. For example, an image draws and a sound plays. A type without a view shows the name of the file.

- A card never reads the file. It only passes the reference.
- A new view in the app serves every card at once, and no card changes.
- A tool that reads a file under its permission gives the reference. The app resolves it on the device that holds the file. Another device shows the text of the part.

### A card is a template, or a script when it acts

A recipe or an extension gives each of its cards in one of two forms:

- A template is a card program that reads the part through `Query("part")`, which gives `{ data, state }`. It has no code. It suits a card that only shows its part, for example a weather report or a receipt. The model writes a template in one try, and the cards of tool results already work this way.
- A card script is a module for QuickJS. It suits a card that answers the owner, or computes what it shows, for example a game or a list that the owner checks.

Use a template while the card only shows its part. Use a script when the card has events or logic. Neither form holds a permission. A template cannot send or update, so it has no reply parts and no event parts.

### A card script draws a program and answers events

```ts
// A module that runs in QuickJS.
export function view(data: unknown, state: unknown): string | undefined
export function on(event: CardEvent, data: unknown, state: unknown): CardEffect | undefined

interface CardEvent { name: string, value?: unknown }
type CardEffect = { send: string } | { update: { state: unknown, text: string } }
```

- `view` returns a card program. It uses the parts of `libs/cards/catalog.ts` in the card language of reply cards. The host draws the program with its own components.
- Some parts name an event: a board of cells that the owner presses, and a button. When the owner uses one, the host calls `on` with the event.
- `on` checks the event against the data and the state, and returns an effect. The host applies the effect with the context of the card.
- A locked card takes no events.
- A script keeps nothing between calls, so a card draws the same after a reload and in an old message.

The catalog gets the parts that name an event: a board of cells and a button. Only a card script can use them. The prompt of the model does not list them, and a program that the model writes with them has a problem.

The board is a grid of short texts. A cell can also hold `black` or `white` for a stone. With `lines`, the cells sit on the crossings of lines. A board can mark cells as picked or closed. A press on an open cell sends the event with the row and the column. The same board draws gomoku, go, a chess board, a minesweeper field, and a calendar month.

### A recipe brings its tools and its cards

A recipe is one thing that the character can do in a chat: when to use it, its steps, its tools, and the cards that draw its parts.

- A recipe can carry a module for QuickJS with its tools and its card scripts. The model writes the module with the recipe.
- A recipe declares the kinds that its tools make. Its kinds start with `recipe/` and its id.
- A tool of the recipe returns a result for the model and parts for the reply. The model reads only the result.
- Each card of a recipe brings an example part.
- When the recipe is on, the host registers its tools and its cards. When the recipe is off or deleted, the host withdraws them. Its parts stay in the history and show their text.

The official cards belong to built-in recipes: reply cards, questions, and stickers. Their switches and settings are the switches and settings of those recipes.

### The owner can edit every recipe

The owner can change every part of a recipe, its code included. The editor shows the module and the templates beside the other fields.

- An edit of the owner needs no new approval, because the owner wrote it. A change that the character proposes waits for approval.
- An edit changes no permission, because a card holds none.
- An edit of a built-in recipe or of a recipe of an extension saves the version of the owner over the original. Restore drops it. An update of the extension keeps the version of the owner.

### Recipes and extensions export as packages

What the owner can import, the owner can export.

- Every recipe exports as one file: its fields, its module, its templates, and the example of each card. A built-in recipe and a recipe of an extension export too.
- An extension exports as its folder, packed in one archive, from the developer settings where it imports.
- An export holds no part of the history.
- An import reads the same package. Its review previews each card with its example.
- An imported recipe waits for the approval of the owner, like a proposal of the character.

### A proposed recipe shows a preview in the chat

The approval card of a proposed recipe draws each of its cards with the example part. The owner can use the preview. It sends nothing and stores nothing.

The approval card has three actions:

- Save and turn on.
- Change it: the owner writes what to change. The text goes back to the model as the result of the proposal, and the model proposes the next version. The card of the old version shows the result.
- Do not save.

Settings shows the same preview on the row of the proposal. An approval in one place settles the other.

### A card that needs the model runs its recipe in the background

A card that asks the model, for example the next move of a game, does not write into the conversation. Its event starts the background run of its recipe, or goes to the run that is open. The run has its own context and the tools of the recipe. It updates the part through the context of the card. When the run ends, it gives the conversation a summary.

### Kind names

- An official kind has no prefix, for example `image`.
- An extension prefixes its own kinds with its extension id, for example `example-dice/roll`.
- A recipe prefixes its own kinds with `recipe/` and its recipe id.
- An extension or a recipe can take over an official kind only with `replaces: true`.

### Extensions register contents and cards together

A Kit of the extension host lets an extension register its tool contents and its cards in its setup. An extension registers a card as data: its kind, `replaces`, and the asset of its card script. The host records the owner of each registration. If one registration fails, the host withdraws every registration of that setup. When the extension stops, the host withdraws all of them. The parts that the extension stored stay in the history and show their text.

### Settings put each thing in one place

- The Recipes page lists the built-in recipes, the recipes of extensions, and the recipes of the owner and the character. Each row shows its source, its switch, and its export, and draws its cards with their examples. The page imports a recipe file.
- The extensions stay in the developer settings, which list, turn on and off, import, and export them.
- The Tool Cards module keeps only the templates of tool result cards and their switch.
- The Chat Extensions module goes, because the Recipes page shows the same things.

## Non-goals

- A migration of stored messages.
- Ranks or priority numbers for cards. A stack has one order: the newest card on top.
- MCP Apps. Its interface talks to its host in both directions, and its host needs its own ADR.

These need their own decisions later. The contract above leaves room for them:

- Time: timers, events at a set time, catching up after the app was closed, and content that opens at a date.
- The stage: motions, expressions, speech, and clothes from a card, and a view for clients without a character.
- Parts outside the bubble: fullscreen, pins, buttons in notifications, and desktop widgets.
- Parts that refer to each other, and views that collect parts from many messages, for example an album.
- The sync of `data` and `state` between devices.
- Budgets: a rate limit on `send`, a depth limit on chained runs, and a budget of model calls.

## Consequences

- A new kind of content needs a part and a card. The bubble components do not change.
- A sent image and an image journal image draw with the same `image` card, and both open the viewer on every platform.
- A `file` part of a sent message shows its file name.
- Copy and cloud sync of today's kinds do not change. A new part copies and syncs as its text.
- The model knows what the owner did on a card.
- An extension card draws and acts in the bubble like an official card. An official card has no rights that an extension card cannot get.
- A recipe that the model writes can bring a game or a tool with its own view into the chat. The owner sees it work before saving it.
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

## Second step

1. Give parts an id and a state, and give every card the context. Move the official cards onto the context.
2. Let a part fall through the stack, and catch a card that throws.
3. Add the note of changed parts to `buildContext`.
4. Resolve references to files of this device, and draw the image journal through them.
5. Make the board a general grid, and refuse the parts of scripts in a program of the model.
6. Move `pending` and `last` onto the cards.

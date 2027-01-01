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

## Decision

### Every part of a bubble has an id, a kind, data, state, and text

The bubble shows parts. Text, tool calls, approval cards, and citations stay in the core. A new slice type holds the content that a tool or a recipe adds:

```ts
interface ChatSlicesPart {
  type: 'part'
  id: string
  kind: string
  data: unknown
  state?: unknown
  text: string
  ended?: true
  wake?: { at: number, name: string, value?: unknown, allows?: Array<'ask' | 'fetch' | 'report'> }
}
```

- `id`: the producer gives each part an id when it makes the part. The id stays the same while the reply streams and after the reply is stored.
- `kind`: the name of the content, for example `image`. The card table uses it to find the card.
- `data`: what the producer made, as JSON. The card of the kind owns its shape. Nothing writes `data` after the part is stored.
- `state`: what the card writes back, for example the moves of a game or the checked items of a list. A part without `state` shows its `data` as it was made.
- `text`: the content as plain text. The card writes it again with each `state`.
- `ended`: the card of the part ended its activity. The part keeps its look and takes no more events.
- `wake`: a timer that a part keeps from before timers lived on the device. The card runtime reads it once into the timers of the device.

A place names one part: the session, the message, and the id of the part.

### The model reads only the text

`text` goes everywhere that needs words: copy, search, session summaries, notifications, the fallback of the bubble, and the model. The model never reads `data` and `state`. A secret that the model must not read lives in `data` or `state` and never in `text`. Examples are the answer of a guessing game and a gift that waits for a date.

With account sync on, a reply carries its slices to the account and to the other devices of the owner, `data` and `state` included. Each later change of a part uploads its message again. The extra fields of a message, its slices included, go to the account as JSON of at most 65,536 characters (`MESSAGE_EXTRA_MAX_LENGTH`, compared with `JSON.stringify(extra).length`). The client drops the slices and the results of tool calls of a longer message, so another device shows only its text. So `data` and `state` keep a secret from the model, not from the account. The timers of a card stay on the device that runs it.

So the `text` of each update carries what matters in the state now: the position or the last moves of a game and whose turn it is, the items of a list and their marks, the numbers of a count. A text such as "Your turn" leaves the character blind to what the owner did. The proposal tool tells the model this where it describes `update`.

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
| Markdown image of the web on its own line of a `text` slice | `image` | `{ src, title }` | none | `slice:<index>:image:<position>` |

A stored message never changes its slices in place, so an id from a position stays the same. The text around a Markdown image stays Markdown, and an image inside a sentence, a code block, or an HTML block stays in the text. The blocks come from the Markdown parser, so a fence of any length and an indented code block count. The images of a sent message count among its images, because a synced message holds only their previews. The store writes the `state` of a `choices` part to `answers`.

- A sent message keeps its layout. Its images and files wrap in one row, and recordings keep their player in `user-item.vue`.

### The model reads the parts that changed

A part changes after its reply, through the owner, the model, or a wake, and a card in an old reply can change while the conversation goes on. So each message of the owner, and each notice, stores `cards`: every part with a state whose `text` differs from its last copy in an earlier message, with its id, its kind, and its `text` at that moment. `buildContext` reads only these stored copies, at the start of their turn. An earlier turn never changes, so the prefix of a request stays the same. A part that nobody changed adds nothing, because the result of its tool already holds what the model made.

### Messages carry no side effects of parts

A part never acts outside its own `state`. A side effect is a call of a tool, and it goes through the approval of tools. Examples are an alarm, an order, and a message to another person.

- To regenerate a reply makes a new reply with new parts.
- To edit or delete a message removes its parts with it.
- A branch copies the parts of each message with their `state`.

### Copy and cloud sync read the text of parts

`getChatHistoryItemCopyText` and `extractMessageText` add the `text` of each `part` slice as a paragraph. The kinds of today keep their rules. A sticker and the images of a sent message add no text, and sent images sync as attachments.

### Tools add parts in two ways

- `toolContents` maps a tool name to a `ToolContent`. Its content replaces the call. `kind` is an open string, and `contentOf` returns `ChatSlicesToolContent[]`, which includes `ChatSlicesPart`.
- A tool call widget can return a part for the reply with `reply`. The call keeps its row in the tool call group, and the reply shows the part under the group. The image journal uses it, so its row keeps the prompt, the mode, and the run again action.

`contentOf` checks each part against the schema of its card. A part that fails goes back to the model as the error of the call, so the model can fix it in the same turn.

### The card table names who draws a kind

```ts
type BubbleCardOwner = { type: 'official' } | { type: 'recipe', id: string }

interface BubbleCard<TData> {
  kind: string
  replaces?: true
  schema: GenericSchema<unknown, TData>
  component: Component<{ data: TData, state: unknown }>
  owner?: BubbleCardOwner
  pendingKey?: string
  last?: true
}

class BubbleCards {
  use: (card: BubbleCardEntry) => () => void
  stackOf: (kind: string) => readonly BubbleCardEntry[]
}
```

- `defineBubbleCard` turns a card into an entry that keeps its schema and its component together. One table holds the cards of every data shape.
- `use` registers a card and returns the function that withdraws it.
- If the kind already has a card, `use` refuses a card without `replaces: true`. A card with `replaces: true` goes on top of the stack of its kind.
- The chat creates one table, `chatBubbleCards`, and registers the official cards: `image`, `sticker`, `card`, and `choices`.
- `owner` names the registration that brings a card. The table records it, so a recipe card cannot show as official or as the card of another recipe.
- `pendingKey` is the key of the translation that the bubble shows while the tool of the kind runs. A kind without one shows the waiting text of reply cards. `last` puts the parts of the kind at the end of the reply. The questions card sets it, because the answers close the reply. `standalone` lets the owner open the card in a window of its own. The window is one more view of the part, as a second chat window is. The core has no branch by the name of a kind.

### A part falls through the stack

The bubble asks the cards of the kind from the top of the stack down. The first card that draws the part wins. A card does not draw a part in three cases:

- The data of the part fails the schema of the card, for example a part from an older version of a recipe.
- A card script returns no program, or a program with problems.
- The component of the card throws while it draws. A card script that returns no element on a state that the bubble did not see, for example under a drag or on a tick of the clock, throws there too.

When no card draws the part, the bubble shows its `text`.

A version of data, when a producer needs one, is a field of `data`. A card that cannot read it lets the part fall to the next card.

### Every card acts through one context

The bubble gives each card the same context. An official card has no other way into the chat.

```ts
interface BubbleCardContext {
  place: { sessionId: string, messageId?: string, partId: string }
  locked: Readonly<Ref<boolean>>
  preview: boolean
  send: (text: string) => Promise<boolean>
  update: (state: unknown, text: string) => Promise<void>
}
```

- `locked` is true after the owner writes after the reply, in an archived chat, and while a send runs. A locked card turns its actions off. A preview, for example in Settings, never locks, so the owner can try its cards. A card script has its own lock, see "Every change of a part goes through its card".
- `preview` is true in a preview, for example of a recipe in Settings. A card script runs its events in the view there and sends nothing.
- `send` sends a message of the owner in the session of the part.
- `update` stores the `state` and the `text` of the part. While the reply streams, the part keeps the new state in memory, and the store writes it when the reply is stored.

### A reference names a file of this device

A part refers to a file that only this device holds with a reference: a prefix, a colon, and an id, for example `gallery:<entryId>`. Each prefix has one resolver. The chat registers one prefix, `gallery`, for the images of the background store. A card turns a reference into a URL with `bubbleAssets.resolve`, which reads reactive state, so the card draws again when the file arrives. A part never stores a URL of a blob, because the URL dies with the page.

### A part that no card draws shows its text

The core shows `text` when the stack of the kind is empty, and when no card of the stack draws the part.

### The image card owns the image viewer

The `image` card draws every image of a bubble: a sent image, its preview while it loads, and an image that a tool made. A click opens the image viewer. `ChatHistory` mounts the viewer, so every app gets it.

### A part is data, and code runs in cards and tools

A part never runs code. Code runs in two places:

- A card draws a part. An official card is a Vue component that ships with the app. Only a component has a valibot schema. A recipe gives a card script, as data.
- A tool produces parts, for example `builtIn_showPart` and the image journal. The tool of a recipe runs in QuickJS and returns a result for the model.

### QuickJS runs the code of recipes

- The runtime is `quickjs-emscripten`. QuickJS compiles to WebAssembly, so the same code runs on web, desktop, and phone.
- The host creates a runtime when it registers the code, and disposes the runtime when it withdraws the code.
- A call into a script stops after 100 ms, and a runtime holds at most 32 MB.
- QuickJS has no `Intl`, so a script cannot read a date in another time zone or calendar. The host gives every script `dates`: `dates.parts(at, { timeZone, calendar })` reads the date of a moment, for example in "Asia/Tokyo" or in the lunar calendars "chinese" and "dangi", which read as numbers, and `dates.at(wall, timeZone)` gives the moment of a time of day in a time zone. They only compute, so they need no capability. A reminder at 8:00 in Tokyo or on a lunar birthday needs them.

### A recipe declares the capabilities that its code uses

A recipe lists each capability that its code uses: `model` to ask the character, `network` to fetch, `files` to open a file that the owner picks, to give the owner a file to save, or to use the folder of the recipe, `timers` to set a repeating timer, and `tools` to call the tools of this computer from a script. Each entry carries one sentence of purpose, written by the recipe. A recipe declares each capability once, so the owner allows the one purpose that the questions and the settings show. A proposal, an import, and a backup with a capability twice fail.

- The edit page of the recipe lists every capability with its purpose. The list of recipes shows none of them.
- An approval of the recipe does not grant them. A use of `model`, `network`, or `timers` asks the owner at the moment it happens, with the purpose, unless the owner turned on "no more asking" for that capability on the edit page. An ask of an event that the model sends in its turn is no use of `model`: it goes back to that model and makes no call. That switch waits for Save like every other field.
- A preview asks the same way, before an approval too: the approval card, the row in Settings, and the edit page. The app only asks, as a prompt of the system asks before a program acts. "Always allow" in the preview of the edit page turns on the switch of that capability.
- The effects `open` and `save` use the file picker and the save of the browser, so the owner acts each time. The scripts read and write only the folder of their own recipe. The row of `files` on the edit page has no switch for that reason.
- A call of `tools` takes the approval of the host, so the capability names a purpose and has no switch of its own.
- A repeating timer runs while the owner is away, so it waits for `timers`. A one-shot timer needs no capability, because it fires once, mostly soon after the owner asked for it.
- A next time that waits for the owner is a question in the ledger of the timers. A restart shows the question again without the event. A refusal removes it.
- A part that a recipe shows draws also when its recipe sets a repeating timer without `timers` or `every`, for example a recipe from before that rule. The result of `builtIn_showPart` gives the model that as `advice`, so the model proposes the change. A proposal must meet both rules.
- The host decides what repeats by what the card does, not by what it says. A timer repeats when it has `every`, or when an event that follows from a timer sets it: the event of the timer, its answers, and its refusals. A card that leaves out `every` gets the question at its first repeat.
- The question says when the timer comes, in the words of the card, for example "weekdays at 06:00", or else its next time. An allowed timer carries the mark `repeats` and the purpose that the owner allowed. The timers that its events set carry both and ask nothing while the recipe declares `timers` with that purpose.
- A use of a capability that the recipe did not declare fails, so the list on the edit page is complete.
- The file tools and Computer Use of the session keep their own approvals.

### One part shows a file of any type

The catalog of card programs has one part for a file, `File`: it takes a reference and a name. The app picks the view by the type of the file. An image draws, a sound or a video plays, and another type shows the name of the file.

- A card never reads the file. It only passes the reference.
- A new view in the app serves every card at once, and no card changes.
- The app resolves the reference on the device that holds the file. Another device shows the text of the part.

### A one-off card is a program, and a card of a recipe is a script

A card program costs little: the model writes it in one try, and it only shows its part. A card script costs more to write and to run, but it can take presses and drags, keep a state, compute what it shows, and draw anything with HTML and SVG.

- A one-off card is a card program. A reply card and the card of a tool result are one-off cards.
- A card of a recipe is a card script. A recipe stays, and the owner uses its cards again, so the cost of a script does not count.
- A card script uses no card program. The model writes one language for a recipe card: JavaScript.

### A card script draws its own elements and answers events

```ts
// A module that runs in QuickJS. `h` and `dates` exist in every card script.
interface CardScript {
  view: (data: unknown, state: unknown, stored: unknown) => CardElement
  on: (event: CardEvent, data: unknown, state: unknown, stored: unknown) => CardEffects | undefined
  // See "A card lists what the character can do on it".
  actions?: (data: unknown, state: unknown, stored: unknown) => CardAction[]
}

export declare const cards: Record<string, CardScript>
// Only a recipe that keeps data beyond its parts exports it. See "A recipe keeps a storage only when its code asks".
export declare const storage: { version: number, migrate?: (value: unknown, fromVersion: number) => unknown } | undefined

declare function h(tag: string, props?: object, ...children: unknown[]): CardElement
interface CardEvent { name: string, value?: unknown }
// CardEffects: see "Every change of a part goes through its card".
```

- `view` returns plain objects: a tag, its props, and its children. The script never touches the page.
- The host reads the objects with `readCardNode` (`libs/bubble-cards/card-node.ts`) and builds HTML and SVG from them. Only the tags, the attributes, and the styles of its allow-lists pass. A value that loads from outside the card or runs code drops. Each card prefixes its ids, so the gradients of two cards never meet.
- The host draws the elements inside a frame that clips them and is the box of fixed elements, so a card never covers the app.
- The frame gives the colors of the app as CSS variables, for example `var(--accent)` and `var(--muted)`. They follow the theme and dark mode.
- Two tags belong to the app. `card` draws the frame of every card of the chat: the surface, and a head with a Tabler icon, a title, a subtitle, and a tone. `icon` draws a Tabler icon by name. A script without `card` gets the plain frame, so every card has the same surface.
- Buttons, headings, paragraphs, small text, and tables without a style get the look of the app. A style of the script wins.
- A recipe is used again later. Its cards read what changes between uses from `data`, and the script keeps only the rules.
- Four props name an event: `onPress` for a press, `onDrag` for a drag, `onZoom` for a pinch, and `onInput` for typing in an `input` or a `textarea`. The host calls `on` with the event.
- A field sends its text as the owner types, and the card only draws it. The field sends it again when it loses focus or the owner presses Enter, and the part stores it then.
- A drag or a pinch sends a move on each frame and an end at the release. The card draws each move from the state that `on` returns, and the part stores only the last state at the end, so a drag never writes the chat on every frame.
- `on` checks the event against the data and the state, and returns an effect. The host applies the effect with the context of the card.
- A locked card draws its elements and takes no events.
- A script keeps nothing between calls, so a card draws the same after a reload and in an old message. Each call evaluates the module again in a new context, so a variable at the top of the module starts again. Only `Date` differs: it gives the time now, so a card can count the time to a date. The card reads it each time it draws.
- `redraw: 'second' | 'minute'` on `card` draws the card again at that pace while it shows. A card shows time that passes this way and stores nothing, so a running timer does not write the chat each second.

The check of a recipe runs `view` with the example of each card and reports every element, attribute, and style that drops. It also runs `on` once for each different event that the elements name, and once for each action. The events of the elements and the timers stop at 64. A note says when the limit left events unchecked, and the recipe still saves. Each element and each action is a way into a new part, so each one runs from the state `null` and the same storage. Only the events that follow from it read what it left: a wake that it sets, and the end of a drag or a pinch after its move. A field sends the text that it shows. The event of a timer that an event sets runs too. Its clock reads the time that the timer fires, because a card that computes its next time from `Date.now()` sets it again only then. `Date.now()`, `new Date()`, and `Date()` read that one clock, also when a module keeps `Date.now` in a variable. A key that `on` returns and that is no effect, also inside `update`, is reported, because the host drops it without a sign. The model reads the report and fixes the card before the owner sees it.

### A script does a job of several steps

A press, a code word, or a timer starts a script, and the card then does the job without a turn of the character. A module exports its scripts in `runs`, and `on` starts one with the effect `run`.

```ts
export declare const runs: Record<string, (helpers: ScriptHelpers) => Promise<unknown>>
/** What each step of this computer does, with the fields of its input and its result. The code of a step is not in the module. */
export declare const locals: Record<string, string>
/** The card that a code word shows. It then gets the event `start`. */
export declare const start: { card: string, data: unknown, text: string }

interface ScriptHelpers {
  value: unknown
  data: unknown
  state: unknown
  stored: unknown
  show: (patch: object, text?: string) => Promise<unknown>
  ask: (prompt: string) => Promise<unknown>
  fetch: (request: string | object) => Promise<{ status: number, ok: boolean, body: unknown }>
  files: { write: (name: string, content: string | Uint8Array) => Promise<string>, read: (name: string) => Promise<string | null>, follow: (name: string, onText: (text: string) => void) => Promise<string> }
  local: (name: string, input: unknown, onStart?: () => void) => Promise<unknown>
}
```

- Each script runs in a QuickJS of its own, in a web worker, with no limit of time or memory. A stop ends the worker.
- At the end of a script, `on` gets the event `name:done` with the value or `{}`, `{ error }`, or `{ refused: true, reason }`. A quit of the app and a new version of the code end a script with the reason `replaced`.
- `view` and `on` get the scripts that run now as their last argument. A flag in the state is wrong after a quit.
- The check of a proposal runs no script. It runs `on` with an error and a stop of each script. It also runs the event `start` with the data that a code word shows, once for each code word of the recipe.
- The module goes to other people with the recipe, and it works the same for them. Commands, programs, paths, and the names of MCP tools differ between computers, so they stay out of it.
- `local` runs a step of this computer. Its code lives in a table of this device, and no recipe file or signature holds it. Another device of the account has no code for the step, because the table does not sync. The chat in which the character wrote the code syncs as every chat does, with the commands in it.
- The host can ask the owner for each command. So work that goes on is one step, which starts once. It keeps its latest state in a file of the recipe, and `files.follow` gives the script the latest text of that file, about once a second. It is no stream of events, because texts between two looks do not come. The card shows this state and no count of its own, because a step can wait for the owner and can start slowly.
- When the code of a step is missing or fails, the script waits. The character gets the step in the chat, with the code of the script that waits. The character answers with code, or with the reason why this computer cannot do the step. One answer serves each script that waits for the step. The first use, another computer, and a broken command take this one path.
- The code of an answer runs at once. The owner started the script, and each command and each desktop action asks by the rules of the host, with the command itself. A card before the run adds nothing: an owner who understands the code reads it in those questions.
- The result of `builtIn_answerCardStep` says how the code ran: its error or its value, and what each call gave. So the character repairs the code in the same turn. Its wait ends early when another message of the chat needs it. The code runs on, and a later error sends the step to the character again.
- A program can end without an error and still do nothing. So this device keeps new code as not confirmed. At the end of a run, the card asks once whether the run worked, for all new steps together. A yes confirms them. A no goes to the character with the words of the owner.
- A run that the owner stops counts as one that ended, because a script can go on until then. The question lives in the ledger with the other questions of the cards, so it outlives a restart.
- A step belongs to the turn that reads its message. When the chat does not take the message, or that turn ends without an answer, the step fails, and the record under the card says so. A command of that turn can wait for the owner, and its result starts a new turn. The step then waits for that turn too. The next press gives the step to the character again.
- A device without the tools for `local` fails the step at once.
- Code belongs to the sentence in `locals` that it was written for. When the recipe gets another sentence, the code does not run any more, and the step goes to the character again. The owner can also notice later that a step does nothing. The character then takes the code back with `builtIn_redoCardStep`. It repairs the code with edits, as it changes the module of a recipe. The owner can change the code in Settings too. This device keeps the code of before, and the history page of the recipe compares it and brings it back. A recipe that goes back to an earlier sentence runs the code of that time again.
- A recipe with steps goes to people with other systems. Before a proposal reaches the owner, a model reads its name, its description, its manual, and the sentences of its steps. A text that names a system, a program, or a path goes back to the character once in a turn.
- A call of a tool takes the approval of the host, as a call of the character does. The switches of the recipe for the approval of the chat hold for it. A command that Auto refuses fails, and the character can take another way, as in the chat.
- A script runs only while the ledger holds its work. A stop of the owner, a stop of its timer, the end of its recipe, and the end of its card all end it. A card that leaves the chat ends its scripts at once: a deleted message, a retry, an archive, or a deletion on another device.
- Three things stop a whole script, and the card gets the reason. `owner` is a no or a stop of the owner. `replaced` is a change of the code or the purpose while the script waits. `unknown` is a call without a known result. No other call of the script starts after that.
- A call without a known result sends no request for new code, because new code runs the same action again. The character reads that nobody knows the result, and checks what the call did.
- A caller that waits for its action gets the result in the same call (`chatRequestSchema.waits`). The question for the owner stays as long as the caller waits, and its command runs beside the commands of the chat. A script is such a caller.
- The end of a script also ends the calls that it did not wait for, because the card then has no stop button for them.
- The host writes a record of every call and draws it under the card, so the code of a recipe cannot hide or change it. The names and the states of the calls stay in the message. Their arguments and results stay on this device, and they leave with their message. The calls of code that the character wrote in the turn are different. The character reads them and their results in the chat, so they sync with it. A recipe that is turned off keeps the record of its card.
- The folder of a recipe moves to the trash when the recipe is deleted.

Scripts run in every app. Only the desktop app has the tools for `local`, so only there does the character learn to write scripts.

### A card lists what the character can do on it

The owner asks the character to work a card, by voice or in text, for example "I drank a cup" on a water log, or "turn the cube half a round". The model needs the events of the card and the shape of their values. A card script tells it with `actions`, in the shape of a tool of a recipe:

```ts
interface CardAction {
  name: string // The event that `on` gets.
  description: string // One sentence for the model.
  parameters?: object // The JSON Schema of the value. An action without it sends no value.
  example?: unknown // A value that the check of the recipe sends.
}
```

- `actions` returns the actions that the part takes now, for example a move only on the turn of the owner. The results of `builtIn_showPart` and `builtIn_cardEvent` list them for the part as it is then, so the model reads them where it acts.
- `builtIn_cardEvent` with the name null reads a card and sends no event. Its actions follow the card as it draws now. Only an event of the card writes its text, so the result gives it as `lastText`, the text of its last event. The model reads it when the card changed without an event of its own, for example after the owner used the storage in another chat.
- The result of an event says `updated` only when the event changed what the host keeps of the card: its state, its text, its storage, its timers, or its end. A question about a timer that the event adds or removes counts as a change of its timers. `waits` names each use of the event that waits for the owner, so the model says that it waits for the approval. A script that returns its state as it was, or stops a timer that is not there, gets `unchanged`, so the model never reports a change that did not happen. The ledger says in the same transaction whether the timers changed. An ask, a report, and a press come back in their own fields of either result.
- A part draws and lists its actions with the same data, state, and storage. `builtIn_showPart` reads a new part with the storage of its recipe. Actions that fail to list go to `advice`, and the part still shows.
- An action names what the owner means: `rotate` with degrees, `pick` with a color, `cell` with a square. `on` turns the value into the state, also for a control that the hand drags, so the model never sends pixels.
- `on` gets an action as it gets any event, and checks the value against the state.
- For a card without `actions`, the model reads the events of the card and the shape of their values from the manual of the recipe that runs. A proposal of such a card writes them in the manual. A decision recipe has no manual: each card of it that the model works lists `actions`, and an answer that sends an event that no action lists names the event and the shape of its value in its hint, which the model reads after it answers. `builtIn_readRecipe` reads a change that waits, so its events can differ from the card that runs.
- The check of a recipe runs `on` once for each action, in the shape that the model sends it: with its `example`, or without a value for an action without parameters. An example of an action without parameters is reported, because it never reaches `on`. An action that the check leaves without an effect is reported, because `on` does not take it or reads another shape of value, and the character presses it for nothing. An action that falls into a branch of `on` for every other event passes the check. Its event gives `unchanged` when the card keeps what it had, so the model reads that the action did nothing.

Other apps declare the actions of their views the same way: App Intents on Apple platforms, AppFunctions on Android, App Actions on Windows, and the tools of WebMCP and of MCP Apps. A button and the assistant run the same handler there, as a press and the model reach `on` here.

### A recipe brings its tools and its cards

A recipe is one thing that the character can do in a chat: when to use it, its steps, its tools, and the cards that draw its parts.

- A recipe can carry a module for QuickJS with its tools and its card scripts. The model writes the module with the recipe.
- A tool of the module is `tools.<name>`, with a `description`, the JSON Schema of its `parameters`, and `run(input)`. While the recipe is on, the conversation gets each tool as `recipe_<id>_<name>`, where `<id>` is the start of the recipe id, so a tool keeps its name when other recipes change. A tool computes, for example the rules of a game, and returns JSON for the model.
- The kind of a card of a recipe is `recipe/<recipe id>/<card name>`.
- A tool of the recipe returns a result for the model. The model shows the cards of the recipe with `builtIn_showPart`.
- Each card of a recipe brings an example part.
- When the recipe is on, the host registers its tools and its cards. When the recipe is off or deleted, the host withdraws them. Its parts stay in the history and show their text.
- The owner's own conversation gets the tools and the cards of every usable recipe. The session of a background recipe gets the tools and the cards of its own recipe.

The official cards belong to built-in recipes: reply cards, questions, and stickers. Their switches and settings are the switches and settings of those recipes.

### The owner can edit every recipe

The owner can change every part of a recipe, its code included. The editor shows the module and the cards beside the other fields.

- An edit of the owner needs no new approval, because the owner wrote it. A change that the character proposes waits for approval, as the next section says.
- An edit of the owner can change the capabilities that the code uses. The owner wrote the edit, so it needs no new approval, and each use still asks unless the owner turned the asking off.

### Recipes export as files

What the owner can import, the owner can export.

- Every recipe of the owner or the character exports as one file: its fields, its module, and the name and the example of each card.
- An export holds no part of the history, and no code of the steps of this computer.
- An import reads the same file. Its review previews each card with its example.
- An imported recipe waits for the approval of the owner, like a proposal of the character.

### A proposed recipe shows a preview in the chat

The approval card of a proposed recipe draws each of its cards with the example part. The owner can use the preview. It sends nothing and stores nothing. When the recipe keeps a storage, a line under the preview says so once the owner acts on it, because a count that starts from the stored data and later goes back reads as a fault otherwise. A card without a storage starts empty each time, so its preview shows no line.

The approval card has three actions:

- Save and turn on.
- Change it: the owner writes what to change. The proposal waits as it is, and the text goes back to the model as the result of the proposal. The model changes the proposal as it changes a recipe, and a new card shows the next version. The card of the old version shows the result.
- Do not save.

Settings shows the same preview on the row of the proposal. An approval in one place settles the other.

A proposal lives as long as its request:

- A rejection removes it, and so does a run that stops before the owner decides.
- A request for changes keeps it until the turn ends, so the next call of the turn changes only what the owner asked for. An approval of a version that changed after its card showed it does the same. The end of the turn removes what no call took.
- A newer call of another conversation that takes the record keeps it for its own card.
- When a Stage starts, the chat removes each proposal of the character that no call holds, for example one whose call ended with a restart of the app. The sweep is an action of the chat that runs where the turns run, so a second tab or window does not remove a proposal whose card waits in the first.
- A recipe that the owner imported is no proposal of the character, so it stays.

### The character changes a recipe with only the changes

The character can change every recipe, one that waits for approval included. A change sends only what changes, because a whole recipe repeats its code: on the recipes of one device, the code was 70 to 92 percent of a proposal, and a whole proposal was 800 to 2900 tokens where a change of one line was 50 to 110.

- `builtIn_readRecipe` reads a recipe in the shape of a proposal, its code and its cards included.
- `builtIn_proposeRecipe` with `recipe` set to a name changes that recipe. A null field keeps its value. `moduleEdits` replace text that occurs exactly once in the code, in order, and an edit that does not apply comes back as a problem. `cards` and `permissions` replace their whole list.
- A recipe that waits for approval takes the change in place.
- A change writes only the fields that it changes, in one write of the store. A field that it leaves keeps what the owner wrote meanwhile.
- An approved recipe runs on as it is. Its change waits in its own record, which names the recipe in `replaces` and keeps in `base` the fields of the recipe when the change began. Settings shows no row of its own for it: the row of the recipe says in red that a new version waits, and the owner opens the new version on its edit page, where the owner approves or rejects it. A later change goes into the same record. An answer of a decision cannot lead to such a record, because its id goes with the approval.
- The approval card shows what the approval saves. A change of an approved recipe names the parts that the approval moves into it, and its title and its approve button say that it changes the recipe. An answer of a decision that leads to another recipe keeps that action, also when the change rewrites the question.
- An approval moves into the recipe only the fields that the change changed since `base`, and the record of the change goes. The recipe keeps its id, its switch, and its source, so its parts in the chat take the new cards. A capability keeps the grant of the owner while its kind and its purpose stay the same. A new or changed purpose asks again.
- An approval carries the content that its card showed. A record whose content another write changed since then stays, and the model reads the recipe again. The content compares as the card lists changes, so a grant of the owner on the card is no change. Settings and the store announce each approval and removal by the id of the record, so a card that waits on it ends with the same decision.
- Each call, its feedback, and the read of a recipe name the recipe by its id, which stays when a change renames it.

### Every change of a part goes through its card

The state of a part has one writer: its card script. Four sources send it events, and `on` turns each event into effects.

- The hand of the owner: a press, the end of a drag or a pinch, or a file that the owner picked.
- The model: `builtIn_cardEvent` sends an event to the latest card of a kind in the conversation, for example the next move of the character. The card changes in place, so a game keeps one board.
- An answer: the reply to an `ask` and the response to a `fetch`, each as the event that it names. An ask without a name answers as `answer`.
- Time: a timer of the card fires.

An event returns any set of effects at once:

```ts
interface CardEffects {
  update?: { state: unknown, text?: string } // The new state of the part, and its text. Without a text, the part keeps its text.
  store?: unknown // The new storage of the recipe, for every part of the recipe.
  end?: true // The activity is over. The part takes no more events.
  send?: string // A message for the owner, as if the owner wrote it.
  ask?: { prompt: string, name?: string } // Ask the character. The answer comes back as the event `name`, or `answer`.
  report?: string // Tell the conversation. The character answers in a new turn.
  wake?: CardWake | { name: string, stop: true } // Set the timer `name`, or stop it.
  fetch?: { url: string, name: string, method?: 'GET' | 'POST', body?: string, type?: string } // Load from the network.
  act?: { emotion: Emotion } // The character beside the chat shows an emotion.
  open?: { name: string, accept?: string } // The owner picks a file. Its text comes back as the event `name`.
  save?: { fileName?: string, text: string, type?: string, name?: string } // The owner saves a file. The event `name` follows.
}

type CardWake = ({ after: number } | { at: number }) & {
  name: string
  value?: unknown
  every?: string // How the timer comes again, in the words of the card. The script sets each next time.
}
```

- `ask` uses the capability `model`. The host asks the character with its persona, the steps of the recipe, the text of the part, and the prompt. The ask has no tools, and the conversation does not see it. An ask of an event of the model goes back to the model in the result of its call. The value of the answer is the parsed JSON when the reply is JSON, else the text.
- The `line` of an answer in JSON is the line that the character says with its voice, with the emotion of the event that the answer starts. A card asks for it when the character takes a turn, for example a move and a short reply in a game. The model writes it in the voice of the character, for this moment of the card. The runtime reads no other field as speech. The chat does not store the line, so a card shows it in its text when the owner needs to read it. An answer that the model gives with `builtIn_cardEvent` speaks nothing, because the reply of the model speaks already.
- `report` delivers one line to the conversation as a notice of the recipe. The character reads it and answers, or stays quiet. On the desktop, the Host asks for each terminal and Computer Use action of the turn that a report starts, also in a session with Full or Auto, because the owner did not start that turn. The same holds for the turn of a message that `send` sent: the message keeps `sentByCard`, the model reads that the card wrote it, and the Auto review does not count it as text of the owner. Both messages keep the id of the recipe in `sentByCard`. A notice that continues a turn of a card keeps the card of that turn too, for example the result of a command that the owner approved or refused there, so the next command of the character asks again. On the edit page of a recipe, the owner can let the turns of its cards keep the mode of the session, for each lane (`keepsSessionMode`). The request carries the lanes of that recipe only, so a grant for one recipe never reaches the cards of another. An approved change of the code turns the lanes off, because the owner trusted the code that was there. The edit page saves the lanes with the code that it shows. A save that changes the code keeps no lanes of the old code, and lanes for code that changed meanwhile do not save. The owner sees a notice labeled as a report of the card, not a message of the owner and not a background task.
- `act` moves the character beside the chat, for example joy when the owner wins a game. `emotion` is one of the nine emotions of a reply: `happy`, `sad`, `angry`, `think`, `surprised`, `awkward`, `question`, `curious`, and `neutral`. Each model shows it as it shows the emotion of a reply. VRM uses its expression presets, MMD its morphs, and Live2D the motion group of the emotion. A model without one shows nothing. The stage plays the emotion and the line of an answer as it plays a reply, in the context that runs the chat turns. The emotion shows only on a stage that shows the character of the card. A line plays as a notice: it waits for the reply that the character says, and does not stop it. No chat turn holds a line, so its interruption stops the playback, and the chat records nothing. A preview in Settings has no stage and plays nothing.
- `fetch` uses the capability `network`. Only `http:` and `https:` go out. The response is `{ status, ok, body }`, with the body as JSON when the response is JSON. A response stops at 256 KB, and a request at 20 seconds.
- `open` and `save` use the capability `files`.
- A refused use comes back as `{ refused: true, reason }`, and a failed use as `{ error }`. The reason is `owner`, `missing` for a capability that the recipe did not declare, `limit` for a call over the limit, `replaced` for a use whose recipe changed its code or its purpose while it waited, or for an ask or a fetch on its way in a context that left, `missed` for an ask or a fetch of the event of a missed time, or `request` for a fetch in a shape that the host does not send, for example with a method other than `GET` and `POST`. A report has no answer, so a report over the limit drops.

The origin of an event decides which effects apply:

- An event of the hand applies every effect. `send`, `open`, and `save` apply only there, because they act for the owner or need the hand of the owner in the view. A press that returns `end` with `send` or `save`, for example "Finish and export", still sends and saves.
- A press of the owner allows one `ask`, one `fetch`, and one `report` in the events that follow from it: its answers and its wakes. An emotion costs nothing and needs no share. A line comes only with an answer, so its ask pays for it. These events share one budget. Each event takes its calls first, and its wake and its answers get what is left. The ledger keeps what is left under an id. The timer, the questions, and the calls name that id, and each call takes its share in a transaction. So the answers of a press and its timer spend one budget, also across a restart. The timers that a timer sets get what its event left.
- Without a press, a part makes each kind of call at most once a minute, for example a fetch on an hourly timer, a daily report, or a retry of an ask whose answer did not fit. A card that loops costs at most one model call and one request a minute.
- An event that brings a refusal or a stop makes no call and shows no emotion, so a refusal never starts another call. The refusal or the stop of a timer sets no timer, so a timer that the owner refused or stopped does not come back, also when the card reads the event as the time of the timer. The refusal of an ask or a fetch can set a timer, for example to try again later.
- An event of the model applies the effects of a press. The model acts on what the owner asked for. A move that the owner asks for leaves the card as the press of the owner does.
- An event of the model that returns `send`, `open`, or `save` changes nothing. These need the hand of the owner, and a card can end with them, for example "Finish and export". The result names them in `press`, and the owner presses the button on the card, which runs all the effects at once.
- The result of `builtIn_cardEvent` carries the `ask` and the `report` of an event of the model back to the model. The model is in the turn already and speaks its own reply. The model answers an ask with the event that the ask names, and reads a report there. None of them starts another model call, so the ask asks the owner nothing. An event that waits for the end of the reply has no model to read it, so its ask makes a call and asks the owner as a press does. The emotion plays. A `fetch` runs as a call without a press.
- A card that the reply of the turn shows takes the events of the model when the reply is stored. The result of the call is only `waits`. No model reads the results of those events, so their `ask` and their `report` go out from the host, as the calls of an answer do. An event that sends, opens, or saves changes nothing then, and no result names it, so the model asks the owner for the press in its reply.

A part lives in its session, not in a view:

- The runtime of the part runs in the context that runs the chat turns, once for every part, also when two windows show it. The view draws the part and sends the events of the hand. A drag sends the state under the hand with its end.
- A part takes events until its card returns `end`. Two parts of one kind live side by side, for example two reminders. `builtIn_showPart` returns the id of its part, and `builtIn_cardEvent` takes the id, or uses the latest part of the kind without one. An archived chat takes no events, and the owner cannot press a part of a reply that still streams.
- A reply stores its parts when the turn ends. An event of the model for a part that the reply of its turn shows waits until then, and the tool answers `waits`. Such a part is the latest of its kind. A turn that stores no reply drops its waiting events when it ends.
- The preview on an approval card takes events while the card waits. Once the owner decides, the preview stops its timers and its questions and takes no more events.
- A use that waits for the owner keeps the purpose and the script of its recipe from the moment the card asked. The question shows that purpose, and an approval runs the use or grants the capability only while the recipe still gives both. Otherwise the card gets the refusal `replaced`.
- A timer is a one-shot timer or a repeating timer. Both are kept the same way. A timer stays while its event runs, so the event sets the next time under the same name. A timer that the card did not set again leaves after its event. A repeating timer carries `every`, the words of the card for when it comes, and the lists and the question show them.
- The host keeps no rules of days or dates. Which days count is the meaning of a timer, for example the work days of the owner, a shift plan, or a birthday. A rule of the host never covers every schedule, and the script of a recipe can.
- A part keeps one timer of each name. A new timer of a name replaces the old one. A timer comes after `after` milliseconds or at the time `at`, in milliseconds since the epoch, and at least 1 second later. `wake: { name, stop: true }` stops the timer of the name, and `end` stops every timer of the part.
- The ledger of the timers (`card-ledger.ts`) keeps every timer, every question that waits for the owner, and every piece of work of the cards. It also keeps the budgets of presses. Work is the fire of a timer, a call that waits for its answer, or a use that the owner allowed. Each change runs in one transaction of the database of the profile (`database/repos/card-ledger.repo.ts`). The profile has one ledger.
- `CardTimerScheduler` runs a ledger for one turn: it arms the clock after each change, fires each timer as work, ends the fire, keeps the questions and the work, and runs the answers of the owner. The chat gives it the database with the turn of its context, and a preview gives it a ledger in memory. So both end, stall, and ask the same way.
- The change of an event goes to the ledger in one transaction: its timers, its questions for the owner, the work of its calls, and the write of its state. An event that cannot keep one of them keeps none, and the card gets the reason.
- The chat stores the state of a part after that transaction. The ledger keeps the write until the chat stored it. A start stores a write that a quit cut off, before any timer fires, and every event of a part stores the writes of its part before it reads the part. So a new timer never meets the state from before its event, and an event reads the state that the last event left.
- Each write names the version of the part that its event read (`ChatSlicesPart.rev`), and the chat takes it only on that version. A write that a newer one passed drops without a change. A write leaves the ledger only after the database of the chat kept it. A ledger that does not read makes the event wait. So the writes keep their order while the timers run, start, or did not start.
- An event keeps the storage of its recipe locked from the read of the script to the change of the ledger. The value of the event lands in the transaction of that change, because the storage (`recipe_state`) and the ledger (`sync_meta`) live in the database of the profile. So the storage, the timers, and the end of the part land together. An event that fails stores nothing, and its card takes the event again.
- While the timers did not start, a change of the part alone goes to the stored ledger by the same rule as in a turn, so an end drops the timers of the part. A ledger that does not save then lets the state change, and an end or a value of the storage waits.
- An event sets timers only while its work is in the ledger. A stop of its chain, the end of its part, or a recipe that turns off removes the work. A late answer then sets no timer. The refusals and the stops that an event brings run with its work, and the work ends after them. So a refusal of a late answer sets no timer either. A refusal of the owner is an answer of the owner, so it runs as a press does.
- A timer keeps the place of its part, the data, the state, and the text that the part had last, and the character of its chat. Each write of the part updates them. Each profile keeps its ledger in its own database, and a switch of profiles loads every window again.
- One context runs the cards and the timers: the leader of the windows when it holds the speech player, else the first window that holds it, else the leader. Each window computes this from the coordination of the windows (`CardTimerOwner`). The leader holds the role `leader`, which every heartbeat carries. A window that timed the leader out, for example after a sleep, reads it again at the next heartbeat and agrees with the others. The context that runs them holds the role `card-timers`. The events of cards, the answers of the owner, and the writes and the stops of timers go to that role. So every part and every timer runs in that one context. Without a holder, an action for the cards waits for the next one.
- A context that starts to run them takes the next turn in the ledger and runs a new scheduler on it. A due timer fires at once. The ledger takes no change of an older turn, so the context that ran them before changes nothing more. A change that comes while the timers start waits for the start. A window can claim the timers for a moment, take a turn, and give them back. While no other context holds `card-timers`, the context that still runs them then takes the next turn. It does so at its next change or at the next change of the windows. While another context holds the role, the windows do not agree yet. A new turn then only takes the timers back and forth.
- A context that stops running them stops its scheduler and frees its runtimes. A call on its way goes on, so a paid answer is not lost. Its answer runs in the next context, as every event of the part that starts after the release does. The fire of a timer ends in the next context. When its event did not run, that context fires the timer again. The questions stay in the ledger, so the next context shows them without their events. Work of a context that closed gets no answer. Its asks and fetches come back to their cards as `replaced`, and the timer of its fire fires again. A web tab that shows only Settings runs them too, so a refresh there keeps the list and the timers.
- A recipe gets a new `enabledId` each time the owner turns it on, and a timer and a question keep the id of the turn in which their card made them. A timer or a question of an earlier turn leaves, also when sync brings the new turn without the turn off, and an answer to such a question sets nothing. Ids, not times, keep the order when the clock of the device changes.
- A restart, an archived chat, or a deleted chat does not stop a timer. Only the script of the card, the owner, or a recipe that turns off or is deleted stops it. When the part of a timer is gone, because its chat was archived or deleted or its message was deleted, the timer shows a new part of the card in the conversation that the character uses now. The new part goes on from the data, the state, and the text that the old part had last, as a new run of a Temporal schedule reads the result of the last run. Every timer of the old part moves to it.
- A part is gone only when that is sure: its session was deleted or archived, or its session loaded without the part. While the session does not load, the timer stays as it is and fires at the next start. A part that its card ended keeps no timers. A crash between the store of the end and the drop of its timers leaves them, so a timer of an ended part leaves when it fires.
- Every timer belongs to a part of a card, and its event runs the script of that card. A reminder that only says a line is a small card too, with its time and a stop button. One kind of target keeps one way to run a timer, one question for its permission, and one rule for a part that is gone.
- When the owner stops a timer outside its card, the card gets the event of the timer with `{ stopped: true }`, so it can show that. The check of a recipe sends this stop for each timer that a card sets. A card that keeps its state, its text, and its storage then gets a problem in a proposal and advice when it shows. When the chat of the part is archived or deleted, the stop runs in a runtime on the part as the timer keeps it, with every effect that a live part applies, a stop of another timer included. The part in an archived chat and the other timers of the part keep the result, so the card shows the stop when its chat comes back or a new part of the card shows. `builtIn_stopTimer` says whether a part of the card keeps the result: a card in a deleted chat has no part, and a stop that the script fails on keeps nothing.
- Two parts of one kind keep their own timers, also in two chats. A reminder at 9:00 in one chat and a weather card at 9:00 in another both fire.
- While a timer waits, the runtime reads the clock about once a minute and again before it fires, because a timer counts only the time that the device is awake. A browser aligns the timers of a hidden window to whole minutes, so the reads come less often there, but each timer still fires within a minute after its time. A timer never fires before its time. A timer that the clock reads more than one minute after its time missed it, because the app did not run or the device slept then. A missed time is not made up. Its event comes with `missed`, makes no call, and plays no emotion, so a greeting or a report of that time never comes late. Its ask and its fetch come back refused with `missed`, so the card does not wait for them. The card updates its state and sets the next time. The record of a miss stays until a time comes on time.
- A timer that missed, or whose event failed, and that the card did not set again, stays stalled. It has no next time and waits for the owner to remove it in the list of timers. A script fails the same way on the same input, so a failed event runs again only when the code of its recipe changes, once, as a missed time. The timer keeps the SHA-256 of the code that it failed on, so a change of the code while no context ran the timers counts at the next start. The timers that come back run one at a time, because a fire can move the timers of its part. Each one is known by its kind, name, time, and chain, which a move keeps, so two parts with the same name and time both come back.
- A timer runs at least once for each time. A crash after the event ran and before its result was stored runs the event again at the next start, because the state of a part and the timers live in two databases, and no transaction holds both. Cloudflare Durable Object alarms and Temporal activities also run at least once.
- A clock that the owner sets back delays a timer, and a clock that jumps forward, a sleep, or a closed app makes it missed when it comes more than a minute late. A timer that missed several times runs once, as an alarm of a Chrome extension runs once after a sleep. The script computes the next time in the local time of the device, so a change of the time zone moves the next times that it computes.
- Every timer belongs to a chain. The timers that the events of a timer set keep its chain, and a timer that another event sets starts a new one. When the owner stops a timer outside its card, or the card stops it from another chain, the chain stops. Its other timers, its questions, and its work go in the same change of the ledger, so the chain stays stopped after a restart. The card hears the stop of each timer. An answer of its events that is still on its way sets no timer, and an approval that the owner gave meanwhile sets nothing. A recipe that turns off removes the timers, the questions, and the work of its cards. A card that stops a timer from its own chain keeps the chain on, for example an alarm that stops itself and sets a snooze with the answer of its ask.
- A question about a next time keeps the purpose and the SHA-256 of the code that it shows. A restart, another context, or a move of the part to a new card shows it again without the event. The state, the storage, and the report of the event then do not repeat. A recipe whose purpose or code changed since ends the question as `replaced`. A timer that the card sets or stops under the name of the question removes the question. A fired timer whose next time waits for the owner leaves, and the question stands for it. The owner cannot see the chat of the part when it is archived, deleted, or the hidden session of a background task. Then the question comes back at once on a new part of the card, in the chat that the character uses now. The lists and `builtIn_listTimers` show the question as waiting, with its next time and the other timers of its chain.
- An approved change of the code of a recipe keeps the timers. The next event runs the new code with the state and the value that the old code left, as Temporal schedules, WorkManager, and Durable Objects leave old data to the new code. An event that fails stalls the timer, and the next change of the code runs it once more, as a missed time.
- Turning off "always allow" for `timers` stops no chain that runs. The owner stops a chain in the list of timers. An allowed chain comes again without a question while the recipe declares `timers` with the purpose that the owner allowed. A new version with another purpose asks again at the next time. A version without `timers` refuses the next time with `missing`.
- A timer of a character that was deleted does not fire, because an ask of a deleted character has no persona and its emotion shows on another character. It stalls with that reason. When the character comes back from the bin, the timer fires once as a missed time, so its card sets the next time and calls nothing.
- A part runs where its ledger is: one profile on one device. The ledger makes an id at its first start, and each part that it runs records it as `runner`. Cloud sync can carry the slices of a reply to another device. That device shows the part and takes no events on it, as for an archived chat. Its timers and its work stay in the ledger that runs it.
- The edit page of a recipe lists its repeating timers, with the next time, the words of the repeat, and the chat of the part, and the owner can stop each one. A one-shot timer is not listed.
- The Recipes page opens a page of every timer, in a group of repeating timers and a group of one-shot timers, with a stop or a remove for each, and the "always allow" of `timers` for each recipe. In the chat, `builtIn_listTimers` shows the same list as a card and names the other timers of each chain in `stopsWith`. `builtIn_stopTimer` stops one with the other timers of its chain, names them in `alsoStopped`, and says in `card` whether the card got the stop. The card of the timers in an archived chat lists the timers without a stop. Until a context reads the timers after a start, the lists show a row of skeleton. The timers can fail to start, for example when the database does not save. Then a card that changes only its state still changes, and a card that sets a timer, asks, or fetches gets the reason. `builtIn_listTimers` gives the reason too. In the own session of a recipe, both reach only the timers of that recipe, and the context of the timers checks the recipe of a stop again. The stop tool stays in every request, so the tool list of a session stays the same across turns.
- An ask or a fetch goes on while the part is off the screen. A use that waits for the owner shows its question in every window that shows the part. While a card has a window of its own, the chat shows only its head, which says that the card waits. The uses wait in a row, and the owner answers them one by one, for example a fetch and a timer of "push every morning". A newer use of the same kind and event takes the place of the one that waits, without a refusal, also when it runs at once. A timer that the card sets or stops drops the question about a timer of its name. Each question has an id, and an answer takes the question out of the ledger, so a second answer to it, for example from another window, decides nothing. Two questions of one event both stay, and each one shows in its turn.
- A preview in Settings runs the same runtime in its view, with a ledger of its own there in memory. The same `CardTimerScheduler` runs it, so its timers, its questions, and its stops follow the same rules. It fires its timers as the chat does, missed times included. It keeps its state there and sends nothing.

### A recipe keeps a storage only when its code asks

The state of a part belongs to that part. Some cards need data across parts and chats, for example a history of results, a best score, or a streak. A recipe keeps one value for this, its storage, in each account.

- The module asks for it with `export const storage = { version: 1 }`. Without the export, `stored` is `null` and `store` drops with a note in the check. A card that needs no storage costs nothing.
- `view`, `on`, and the `run` of a tool get the value as `stored`. `store` replaces it. Every origin of an event applies `store`, an event of the model included. The value stays on the device, and account sync does not carry it.
- The value lives in its own IndexedDB database, `airi-recipe-storage`, with one record for each recipe and account. Each record keeps the value, the version that wrote it, and the time. The value holds at most 256 KB of JSON.
- A change of the code keeps the value while the version stays. A new version reads an older value through `storage.migrate(value, fromVersion)`. Without `migrate`, the cards read `null`, and the approval card of the change shows a red warning before the owner decides.
- A preview reads the storage of its recipe and stores only in its view.
- The edit page of a recipe shows the size, the time, and the version of the value. The owner can read the JSON and clear it. Removing the recipe removes its storage for every account, and deleting all data clears the database.
- The storage never leaves the device. The file of an exported recipe and the backup of the settings carry no storage, because the value is about the owner, for example a history of results.

### Kind names

- An official kind has no prefix, for example `image`.
- A recipe prefixes its own kinds with `recipe/` and its recipe id.
- A card takes over a kind that has a card only with `replaces: true`.

### Settings put each thing in one place

- The Recipes page has its own entry on the settings home. It lists the built-in recipes and the recipes of the owner and the character in one list. Each row shows its switch and draws its cards with their examples. A recipe of the owner or the character also shows its author, its signature, and its export. The page imports a recipe file.
- The Tool Cards module keeps only the templates of tool result cards and their switch.
- The Chat Extensions module goes, because the Recipes page shows the same things.

## Non-goals

- A migration of stored messages.
- Ranks or priority numbers for cards. A stack has one order: the newest card on top.
- MCP Apps. Its interface talks to its host in both directions, and its host needs its own ADR.
- Cards and recipes from extensions. An extension adds tools and windows through its Kits. A case that needs its cards in the chat gets its own ADR.

These need their own decisions later. The contract above leaves room for them:

- Time: content that opens at a date.
- The stage: motions and clothes from a card, and a view for clients without a character.
- Parts outside the bubble: fullscreen, pins, and buttons in notifications.
- Parts that refer to each other, and views that collect parts from many messages, for example an album.
- The sync of `data` and `state` of a message over the limit of the account.

## Consequences

- A new kind of content needs a part and a card. The bubble components do not change.
- A sent image and an image journal image draw with the same `image` card, and both open the viewer on every platform.
- A `file` part of a sent message shows its file name.
- Copy and cloud sync of today's kinds do not change. A new part copies as its text, and it syncs with its slices while its message stays in the limit of the account.
- The model knows what the owner did on a card.
- A recipe that the model writes can bring a game or a tool with its own view into the chat. The owner sees it work before saving it.
- The tool call widgets stay for the unfolded rows of a call.

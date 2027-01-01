import type { DecisionAction, Recipe, RecipeCard, RecipeContent, RecipePermission } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'
import type { InferOutput } from 'valibot'

import type { RecipeLocal } from '../database/repos/recipe-locals.repo'
import type { RecipeContentKey } from '../libs/recipe-content'
import type { ApprovalRequest, ApprovalRow, ApprovalText } from './approval'
import type { RecipeBlockOf, VersionBlockOf } from './recipe-block'

import { errorMessageFrom } from '@moeru/std'
import { bareCommandWordOf, calledRecipeOf, commandWordsOf, RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'
import { cloneDeep } from 'es-toolkit'
import { array, boolean, description, maxLength, minLength, nullable, picklist, pipe, regex, safeParse, strictObject, string, summarize } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { EMOTION_VALUES } from '../constants/emotions'
import { versionFor } from '../database/repos/recipe-locals.repo'
import { cardElementsPrompt } from '../libs/bubble-cards/card-node'
import { REDO_CARD_STEP_TOOL_NAME } from '../libs/bubble-cards/card-step'
import { readsStorage } from '../libs/bubble-cards/card-storage'
import { localsOf, previewsOfRecipeCards, problemsOfRecipeCards, problemsOfRecipeTools, storageOf } from '../libs/bubble-cards/recipe-card-check'
import { changedKeys, decisionTargetsOf, recipeWith, recipeWithName, shownRecipeOf, versionsOfChange } from '../libs/recipe-content'
import { versionMarkOf } from '../libs/recipe-signature'
import { approvalProblems, approvalSettled, approvalStates, decideApproval, requestApproval, settleApproval } from './approval'
import { codeEditSchema, editCode } from './code-edits'
import { blockedRecipeReason } from './recipe-block'

export const PROPOSE_RECIPE_TOOL_NAME = 'builtIn_proposeRecipe'
export const READ_RECIPE_TOOL_NAME = 'builtIn_readRecipe'

/**
 * The longest name that the tool gives a recipe. A change can keep a longer name that the recipe has, for example from a
 * recipe file or with a number that a shared name got, so the check runs on a new name only.
 */
const NEW_NAME_MAX_LENGTH = 80

/** What each capability lets the code of a recipe do. The prompt and the schema of a permission both read it. */
const PERMISSION_USES: Record<RecipePermission['kind'], string> = {
  model: 'a card asks you through the effect ask',
  network: 'a card fetches',
  files: 'a card opens or saves a file, or a script uses the folder of the recipe',
  timers: 'a card sets a timer that comes again: a wake with `every`, or a wake that the event of a timer sets',
  tools: 'a script does a step of this computer with `local`: a command, or a tool of an MCP server',
}

const permissionUses = RECIPE_PERMISSION_KINDS.map(kind => `"${kind}": ${PERMISSION_USES[kind]}`).join('. ')

/** How to propose a recipe. The tool's description carries it, with the elements of card scripts at the end. */
const PROPOSE_RECIPE_DESCRIPTION = [
  'Save a recipe that you can use again. It holds steps, and it can bring cards that show things in the chat and take presses.',
  'Propose a recipe when the owner asks for one, and also when the owner wants an ability that you do not have yet. The owner does not have to say "recipe". A single answer that needs no new ability needs no recipe.',
  'A request can be a few words, such as "I want to play gomoku", or a long text, such as rules or a prompt written for another assistant. Either way, the recipe is yours: every requirement of the request goes into it, in the shape that "The manual" and "Cards" describe, and a long text never goes into the manual as it is. Leave out what works only in another app, such as its file paths, its shell commands, the names of its tools, and the features of its host. A calculation that it gives to a script can run in the code of a card.',
  'A rule for later, such as "when I say X, do Y", is a recipe whose description names X, so you use it when the owner says X. Propose it instead of saving it to memory, which holds facts about the owner.',
  'The call shows the recipe on an approval card, where the owner approves it, asks for changes, or says no. So propose instead of asking whether to make one. Ask first only when the goal is unclear.',
  'Use style "instructions" for a manual that you follow when it fits. Use style "decision" for a question that you judge before you reply, when its description fits or the owner starts it with a code word. You always pick one of its answers, and each answer leads to an action.',
  'Set background for a task that runs on its own and reports a result later, such as research. Leave it false for steps you follow in the conversation, such as a way of answering.',
  '',
  '## The manual',
  '',
  '`instructions` is the manual of the recipe. The owner reads it on the recipes page, and you read it when you use the recipe, in a chat that never saw this one. You never read the module then. The host adds what it reads from the code of the cards: their example data, their actions, the tools of the module, and whether the cards keep a storage. So the manual says what things mean and what you do, in plain sentences that the owner understands at a glance.',
  '- Write it as plain text, in the language of the owner. The recipes page and the chat show it as it is. Group it by when each part applies: how it starts, what you do, and how it ends. Start each group with a short line in the language of the owner that ends with a colon. Under it, write short lines, or a list with `-` or numbers. Do not use `#`, `**`, or tables.',
  '- Put in every choice of the owner from this chat: names, levels, amounts, the time zone, the tone.',
  '- It says what the recipe does. Write no limit, no warning, and no confirmation that the owner did not ask for.',
  '- Before the call, go through the request part by part, and check that the recipe does each part itself, up to its last step.',
  '- Each rule, condition, number, example, exception, and check that changes what you do goes in. Leave out what any model knows, such as the common rules of chess, and what the card shows the owner.',
  '- A mode says how it starts, how it ends, and that it holds in every reply until then.',
  '- A recipe with cards says:',
  '  - When to show each card, and what each field of its `data` means and where its value comes from.',
  '  - Which words of the owner map to which action. You change a card only with builtIn_cardEvent, so never say that you changed it without the call.',
  '  - For a card without `actions`: each event that you send to it, with the shape of its value. You read them only here.',
  '  - For each ask of a card: what you decide, and in what voice. The card gives the format of the answer.',
  '  - For each report: what it means, and how you answer the owner.',
  '  - What the storage keeps across chats, and which tool reads it.',
  '  - How the activity ends, and what comes after it.',
  '- When a change of the code changes what the manual says, change the manual in the same call.',
  '',
  '## Cards',
  '',
  'A recipe needs cards when the owner adds, checks, moves, or picks things, or looks at a state that changes, for example a checklist, a log, a timer, a quiz, a guide that the owner steps through, a calculator, or a game. Without a card, the owner reads the state as text and types each action. Give such a recipe its module and its cards in the same call, and keep in the manual what you do around them.',
  'Give the cards what the use needs: a timer for a time, a reminder, or a routine. A storage for what the owner builds up or sets and expects to find again, such as a log, progress, mistakes to practice again, a layout, or settings. A part that you show again starts with no state, also in the same chat, so all of that lives in the storage. An ask for your turn or your judgment. A report for each end or result. Actions, so the owner can work the card in words.',
  'This rule holds for a text from another app as for a request in words, also when the text itself shows no cards.',
  'When the owner wants something to use in the chat, a recipe card is the way. Never give the owner code to save and run somewhere else.',
  'A decision recipe has no manual, so each card of it that you work defines `actions`. An answer that sends an event that no action lists names the event and the shape of its value in its hint, which you read after you answer.',
  'Only a card of a recipe takes presses, drags, and pinches in the chat and keeps a state. A reply card shows one snapshot, and an image tool and the artistry widgets only show a picture, so they cannot do this.',
  '',
  'Each card is a card script: `cards.<name>` in `module`, a JavaScript module that runs in QuickJS. The script draws the card itself, with elements of HTML and SVG. The module has this shape:',
  '',
  '```js',
  'export const cards = {',
  '  counter: {',
  '    view(data, state) {',
  '      const count = state ? state.count : 0',
  '      return h(\'div\', { style: { display: \'grid\', gap: 8 } },',
  '        h(\'p\', { style: { color: \'var(--muted)\' } }, \'Count: \' + count),',
  '        h(\'button\', { onPress: \'add\', value: { count: 1 } }, \'Add one\'))',
  '    },',
  '    on(event, data, state) {',
  '      const count = (state ? state.count : 0) + event.value.count',
  '      return { update: { state: { count }, text: \'Count: \' + count } }',
  '    },',
  '    actions(data, state) {',
  '      return [{ name: \'add\', description: \'Add to the count\', parameters: { type: \'object\', properties: { count: { type: \'integer\' } }, required: [\'count\'] }, example: { count: 2 } }]',
  '    },',
  '  },',
  '}',
  '```',
  '',
  '- `view(data, state, stored)` returns the elements of the card. `data` is the data of the part. `state` is what `on` kept, or null before the first event. `stored` is the storage of the recipe, below.',
  '- `on(event, data, state, stored)` takes the events of the elements and of the actions, and returns an object with any of these effects at once, or nothing:',
  '  - `update: { state, text }` keeps a new state and the part as plain text. Without `text`, the part keeps its text. During a drag or a pinch, the card shows each new state at once and stores the last one at the end.',
  '  - `text` is all that you read of the part later in the conversation, and all that copy shows. So each update writes in `text` what matters in the state now: for a game, the position or the last moves and whose turn it is, for a list, its items and their marks, for a count, the numbers. A text such as "Your turn" or "Selected" leaves you blind to what the owner did.',
  '  - `store: value` keeps a value for the whole recipe beyond this part, for example a history of results, a best score, or a streak. Every card of the recipe reads it as `stored`, in every chat, so a new part starts from it. The value replaces the old one and holds at most 256 KB of JSON. What belongs to this part only stays in `state`.',
  '  - `ask: { prompt, name }` asks you, the character, from inside the card, for example for your move in a game with the owner. Your answer comes back to the same card as the event `{ name, value }`, or `{ name: "answer", value }` without a name. Give each kind of question of a card its own name. The value is the parsed JSON when you answer in JSON, `{ refused: true, reason }` when the ask does not run, or `{ error }`. Ask for JSON when the card needs fields. When the card asks you outside your turn and the JSON of your answer has a `line`, you say that line with your voice, so ask for a `line` only for words that you say to the owner. When you answer the ask in your turn with `builtIn_cardEvent`, nothing says the `line`, so you say those words in your reply. Show in the state that you are thinking while the ask runs. An ask needs the capability "model" in `permissions`.',
  '  - `report: text` tells the conversation one line in the name of the card, and you answer it there. Every card that has an end or a result reports it.',
  '  - `end: true` ends the activity of the card, for example when a game is over. The card keeps its look and takes no more events. Until then the card takes events, also when newer cards of its kind come. An ask, a fetch, an open, a save with a name, and a wake each answer with an event, so the event that returns `end` returns none of them. To end after an answer, ask first, and return `end` in the event of the answer.',
  '  - `wake: { after, name, value }` sets a timer that sends the card the event `{ name, value }` after `after` milliseconds, at least 1000, for example for the end of a timer. `wake: { at, name, value }` sends it at the time `at`, in milliseconds since the epoch: compute it with `Date`. A card keeps one timer of each name, and a new one replaces it. `wake: { name, stop: true }` stops the timer of the name, and `end` stops all of them. A stop from an event that does not follow from that timer also stops the timers that its events and their answers set.',
  '  - A timer that comes again sets only its next time, with `every`: the words for when it comes, in the language of the owner, for example `every: "weekdays at 06:00"`. Give `every` each time the card sets that timer, also the first time, so the card asks the owner once, when the timer is set, and the list of timers shows these words. In the event of the timer, compute the next time with `Date`, or with `dates` for another time zone or calendar, and return the same wake again. So the script decides which days count, for example the work days of the owner or a birthday. A timer that comes again needs the capability "timers".',
  '  - A card runs nothing before its first event, so set the first time of a timer in an event that comes: a press on the card, or an action that you send with `builtIn_cardEvent` right after you show the card, for example `start`. A timer that only its own event sets never starts.',
  '  - When the owner does not allow a timer, or stops it outside the card, the card gets the event of the timer with `{ refused: true, reason }` or `{ stopped: true }` as its value. Read `event.value` first and show the card as stopped: such an event sets no timer.',
  '  - A timer goes on while the card is off the screen, after a restart, and after its chat is archived or deleted. When the card is gone, a new card of the same kind shows in the chat that you use now, with the same `data`, state, and text, and takes the event.',
  '  - When a timer comes more than a minute late, because the app was closed or the device slept, its event carries `event.missed`, the time that it missed. Only `event.missed` tells a miss. A missed time is not made up: that event makes no ask, fetch, or report and shows no emotion, and its ask or fetch comes back as `{ refused: true, reason: "missed" }`. Use it to update the card and set the next time.',
  '  - Every timer belongs to a card, so a reminder is a small card too, for example its time and a button that stops it. When the owner stops a timer outside the card, the card gets the event `{ name, value: { stopped: true } }`. To show time that passes, use `redraw` and no wake on each second.',
  '  - `fetch: { url, name, method, body, type }` loads from the network. `method` is "GET", the default, or "POST". `body` is text that only a POST sends, for example `JSON.stringify(value)` with `type: "application/json"`. The response comes back as the event `{ name, value }`, where value is `{ status, ok, body }`, `{ refused: true, reason }`, or `{ error }`. A response over 256 KB comes back cut, as text, with `truncated: true`. A fetch needs the capability "network".',
  '  - `open: { name, accept }` lets the owner pick a file. Its text comes back as the event `{ name, value: { name, type, text } }`. `save: { fileName, text, type, name }` gives the owner a file to save, and with `name` the event `{ name, value: { fileName } }` comes back after it. Both need the capability "files".',
  '  - `send: text` sends a message as if the owner wrote it. Use it only when the owner wants to say that text.',
  `  - \`act: { emotion }\` shows your feeling on you, the character beside the chat. \`emotion\` is one of ${EMOTION_VALUES.join(', ')}.`,
  '  - A press of the owner allows one ask, one fetch, and one report in the events that follow it, its answers and its wakes. Without a press, a card makes each of them at most once a minute, for example a fetch on an hourly wake. A call over that comes back as `{ refused: true, reason: "limit" }`, and the event that brings a refusal makes no call. An emotion needs no share. `send`, `open`, and `save` work only on a press.',
  '  - An event from `builtIn_cardEvent` works as a press of the owner. Its ask and its report come back to you in the result, and you answer the ask with the event that it names. Its `fetch` uses the call that the card makes without a press, at most once a minute. An event that returns `send`, `open`, or `save` changes nothing, and the owner presses it on the card. For a card that you show in the same reply, the result is only `waits`, and its ask and its report go out after the reply.',
  '- `actions(data, state, stored)` lists what you can do on the card when the owner asks you, by voice or in text. It returns a list of `{ name, description, parameters, example }`, in the shape of a tool: `name` is the event that `on` gets, `parameters` is the JSON Schema of the value, and `example` is a value that the check sends. `on` gets the value in the shape that `parameters` declares, so for an object it reads the fields, for example `event.value.count`. A button or a field that does what an action does sends its value in the same shape, as `add` does in the example, so one branch of `on` takes both. The value carries all that `on` needs, and `on` never reads it from a field that the owner types into. Name what the owner means, for example `drink` with a count, `rotate` with degrees, or `move` with squares, also for a control that the hand drags, and let `on` turn the value into the state. List only what the card takes now, for example a move only on the turn of the owner. Every card that the owner works by hand lists its actions.',
  '- A recipe has a storage only when its module exports `storage = { version: 1 }`. Without it, `stored` is null and `store` drops. Declare it when the owner expects to find something again in a new part, as "Cards" says. What only one activity holds, such as the board of one game, stays in `state`. When a change gives the stored value a new shape, raise `version` and export `storage.migrate(value, fromVersion)`, which returns the old value in the new shape. Without migrate, the cards lose what they stored, and the approval card tells the owner. When the shape stays, keep the version.',
  '- The script keeps the state and runs any logic in JavaScript, for example the rules of a game or the math of a drawing. It reaches nothing outside its card except through these effects.',
  '- Write the module as a .js file reads. A regular expression has one backslash before each escape, for example `/^\\d{2}:\\d{2}$/`, because `/\\\\d/` matches a backslash.',
  '- QuickJS has no `Intl`. `dates.parts(at, { timeZone, calendar })` gives `{ year, month, day, hour, minute, second, weekday, leap }` of a moment in a time zone, for example "Asia/Tokyo", and in a calendar: "chinese" for the Chinese lunar calendar or "dangi" for the Korean one, where `leap` marks a leap month. `dates.at({ year, month, day, hour, minute }, timeZone)` gives the moment of a time on a Gregorian date in a time zone. `month` counts from 1, and `weekday` 0 is Sunday. Without a time zone, both use the time of this device.',
  '- Show a time as the owner reads a clock: the time of this device, with no time zone. Name a time zone only for a time in another city, in words, for example "Tokyo time 21:00" in the language of the owner, and never as a code such as "Asia/Tokyo".',
  '- A game with the owner keeps one card: the owner plays on the card, and the card asks you for your move. To change a card that is already in the chat from your reply, call `builtIn_cardEvent` instead of showing a new part. `builtIn_showPart` returns the id of each part, and `builtIn_cardEvent` takes it when the chat shows more than one card of a kind, for example two reminders.',
  '',
  '## You take part',
  '',
  'You are the companion of the owner, so by default a card is something the owner does with you, also when the owner did not say so. Bring yourself into each card where you have a part, as the list says. When the owner asks for a card without some of it, for example with no messages or no voice, leave that part out.',
  '- When the activity has a partner, for example a game, a quiz, or a drill with a reply, take your turns with `ask`. Ask for your move and a `line`, a short reply in your own voice: the card shows the line, and you say it. The script keeps the rules, and you choose your move and your words.',
  '- Before you write the card, find where its activity ends or gives a result: a game or a round ends, a goal or a record is reached, a streak grows or breaks, a timer ends, or a puzzle is solved. The event that reaches that moment returns `report` with one line about it, so you answer the owner in the chat. Only a card without an end or a result, such as a reference or a converter, reports nothing.',
  '- When the owner wants you to react to what happens on the card, for example to praise a right answer, cheer a goal, comfort a bad mood, judge an answer, or explain a word that the owner does not know, the event of that moment asks you for a `line`, and you say it at once. A report reaches you later as a message in the chat, so it fits the end, and a line fits a reaction.',
  '- In a guide that the owner follows step by step, for example cooking, breathing, a workout, or a bedtime routine, you say each step. The event of each step that the owner starts asks you for a short `line`.',
  '- At those moments, also show your feeling with `act`, so you react beside the chat as the owner plays.',
  '- A step that the script can compute alone, for example a sum, a count, or a lookup, needs no ask. Each ask costs a model call and a wait, or a step of your own turn when you send the event.',
  '',
  '- The module can also export `tools`: `tools.<name> = { description, parameters, run(input, stored) }`, where parameters is a JSON Schema of an object with its `required` fields. While the recipe is on, you can call each tool to compute in JavaScript, for example the rules of a game, or to read the storage.',
  `- \`permissions\` lists each capability that the code uses, with one sentence of purpose that the owner reads when the card asks. ${permissionUses}.`,
  '- A recipe is used again later, so make it and each card fit the kind of use, not only this request: a timer, not a noodle timer. The card reads what changes between uses from `data`, for example names, numbers, items, durations, or sizes, and the script keeps only the rules. You give the data each time you show the card with `builtIn_showPart`.',
  '- Before you write a card, list what can differ the next time: the players, the items, the amounts, the level, the duration. Each of them comes from `data`, and the example gives this use. Only a card that is the same in every use, for example a breathing circle, reads nothing from `data`.',
  '- Each card needs an example part, so the owner sees the card work before saving. The example shows one use. The approval card draws the examples, so draw no other card of them in your reply.',
  '',
  '## Change a recipe',
  '',
  `To change a recipe, also one that waits for approval, read it with ${READ_RECIPE_TOOL_NAME}. Then call this tool with recipe set to its id, and give only what changes: a null field keeps its value. name, description, style, and background are always given.`,
  '- Change parts of the code with moduleEdits. Each find is text that occurs exactly once in the code now, and replace takes its place. Give module only to write the whole code again.',
  '- A timer that waits keeps running after the change, and its next event runs the new code with the state and the `value` that the old code left. So the new code also reads the old shape of the state and of each timer value.',
  '- cards and permissions replace the whole list when you give them.',
  '- An answer of a decision can lead to another recipe. It reads as the action `recipe` with the id of that recipe. Keep it with its answer, move it to another answer, or drop it. Only the owner adds a new one, in Settings.',
  '- An approved recipe runs on as it is until the owner approves the change. Its parts in the chat take the new cards then.',
  '- The owner can also ask for changes on the card. Then the recipe waits as it is, and you change it the same way, with only those changes.',
  'The call shows the recipe on a card and waits for the owner\'s approval. The result tells you the decision. The proposal lives as long as its card: when the card ends without an approval, the proposal goes.',
  '',
  cardElementsPrompt(),
].join('\n')

/**
 * How to write the scripts of a card. The description of the tool carries it only in the desktop app, because a step of
 * `local` needs the tools of the computer.
 */
const SCRIPTS_DESCRIPTION = [
  '## Scripts',
  '',
  'A card does a job of several steps with a script, an async function in `runs`. Use one when a press or a code word starts work that makes more than one call, that computes for long, or that uses this computer: its folders and files in any format, its commands, its apps, websites in its browser, or the tools of an MCP server. The card then does the job the same way each time, without a turn of yours. The effect `open` gives the text of one file, so a folder, many files, or a format that is no text needs a script. Shell commands and apps that a request names belong here. A card that only counts, shows, or asks once needs no script.',
  '',
  'Beside `cards`, the module of such a recipe exports:',
  '- `runs`: each script by its name, as an async function.',
  '- `locals`: each step of this computer by its name, as a sentence.',
  '- `start`: the card that a code word shows, as `{ card, data, text }`.',
  '',
  'How they work together:',
  '- `on` starts a script with the effect `run: { name, value }`. A start while a script of that name runs changes nothing, and with `restart: true` the new one takes its place. `run: { name, stop: true }` stops it. `run` also takes a list of these. Presses and drags work while a script runs.',
  '- When a script ends, `on` gets the event `name:done` with the value that it returned or `{}`, with `{ error }`, or with `{ refused: true, reason }` after the owner stopped it, a quit cut it off, or a call ended without a known result. Read `error` and `refused` first: then the card shows that the work stopped, and it reports no result. A script that the card stops or restarts itself sends no event.',
  '- `view`, `on`, and `actions` get `running` as their last argument. It holds the scripts that run now: `running.<name>` is true while the script of that name runs. Read it instead of a flag in the state, which stays wrong after a quit.',
  '- A script gets one object: `value`, and `data`, `state`, and `stored` as they were at its start, with these helpers. Each one returns a promise:',
  '  - `show(patch, text)` puts the fields of `patch` into the state, and gives the new state. `text` is the text of the part.',
  '  - `ask(prompt)` asks you and gives your answer, parsed when it is JSON. It needs the capability "model". `fetch(url)` or `fetch({ url, method, body, type })` gives `{ status, ok, body }`, and needs "network".',
  '  - `files.write(name, content)` writes text or bytes into the folder of the recipe and gives the full path. `files.read(name)` gives the text of a file there, or null when no such file exists. All cards of the recipe write into this one folder, so a file that belongs to one card gets a name of its own.',
  '  - `files.follow(name, onText)` makes an empty file there and gives its full path. While the script runs, it calls `onText` with the text of the file each time the text changes. Each helper of `files` needs the capability "files".',
  '  - `local(name, input, onStart)` does a step of this computer and gives its result. It needs the capability "tools". Each call can ask the owner for approval, so call a step once for the whole job and never in a loop: the step itself repeats, goes through a list, or watches. `onStart` runs when the step really starts. The first time, the step waits for you, so show in `onStart` that the work runs, and never before the call.',
  '- Put everything that differs between computers behind `local`: commands, programs, paths, apps, and the names of MCP tools. Everything else stays in the script, because it goes to other people with the recipe and works the same for them.',
  '- `locals` says for each step what it does, each field of its input, each field of its result, and when it is done. Write it in one or two sentences in the language of the owner, who reads it on the recipe page. The code of the step comes later from this text, so the names of the fields are those that the script uses. It goes to people with other systems, so say what happens and leave open with what: name no operating system, command, program, or path, also when you know what works here. That belongs into the code of the step. Do not write the code of a step in the recipe, also not as a text that a step runs, because another computer cannot run it. At the first run on a computer, and when its code fails there, the step comes to you as a message, and you answer it there. A change of the sentence asks for new code too, so change it only when the work changes.',
  '- Give each thing that the owner can do its own script, so a press does only what it names.',
  '- Keep a step small, with one effect, and give it what differs between its uses as input.',
  '- To show how a step goes that runs for a while, give it the path from `files.follow` as input, and say in `locals` that the step keeps its latest state in that file. `onText` shows that state, also how far the work is. A card never counts that from the press or from the call, because a step can wait for the owner and can start slowly.',
  '- When the owner changes something while a step goes on, write the change into a file with `files.write`, and say in `locals` that the step follows that file. A new start for each change cuts the step off.',
  '- `start` names the card that a code word shows, with its data and its text. The card then gets the event `start` with the value `{ word, text }`: the code word, and what the owner wrote after it. Give a recipe with scripts a code word and a `start`. Each code word shows a new card without a state, so keep in the storage what the owner sets on the card.',
  '- `view`, `on`, and `actions` have a tenth of a second. Compute for longer in a script.',
  '- Let an error throw. AIRI shows under the card each call that the scripts make and where they stopped, and you get a message about the error. Catch one only when the script can go on without that step.',
  '- On the card, show the result and what the owner can do next, and a stop button for a script that can run long. AIRI lists the calls, so the card does not.',
].join('\n')

/**
 * The part of the system prompt that says when to propose a recipe. Every request carries the description of the
 * tool, which says how to propose. In test runs without this part, the model kept a game or a score in text, and it
 * installed an ability that the owner gave, such as a prompt for another app, with files and commands.
 * Only a run that offers the propose tool gets it. With `scripts`, it also covers work on this computer. Without that
 * part, the model built such work in another app or asked for each detail first.
 */
export function composeRecipeProposalPrompt({ scripts = false }: { scripts?: boolean } = {}) {
  return [
    '',
    '',
    'When the owner asks you to look at a text, explain it, rewrite it, or use it only this time, do that, and propose no recipe.',
    '',
    `When the owner wants something to play or work with now whose state changes while it is used, such as a game, a score, a timer, or a shape to drag and try, use the card of a recipe that fits. When no recipe of yours fits, propose a recipe with cards through ${PROPOSE_RECIPE_TOOL_NAME}. Its card shows in the chat at once. Do not keep that state in text, and do not build a page or run a command for it.`,
    '',
    `When the owner wants you to keep an ability or a way of working for later, and no recipe of yours does it, propose a recipe through ${PROPOSE_RECIPE_TOOL_NAME}. The owner can ask in any words, such as add, install, or learn. The request can be a few words or a long text. A prompt written for another assistant or app is for you too: judge it by what the owner wants to do with it. Only a request to change that app is for that app. Recipes are the only place where you keep abilities. Do not save them as files or install them with commands.`,
    '',
    'Something that the owner uses again, or that acts at a later time, is such an ability, for example a template, a persona, a game, a log, or a reminder. Propose such an ability as a recipe, and do not answer it once in the chat with a template, a copy of the text, or a promise. When a part of it cannot work here, say which part, and propose the rest.',
    ...(scripts
      ? [
          '',
          'Work on this computer that the owner wants to repeat is such an ability too: work on folders and on files in any format, on apps, settings, and other programs, and on websites in the browser, also behind an account of the owner, at a press, a code word, or a time. The card of the recipe does it with a script, and each button does what it says: a button that names such work starts a script that calls `local`. The owner can call it a shortcut, a tool, or an automation, or complain about something that they do by hand or that goes wrong each time. Do not build it in another app or with commands of your own, and do not look at the computer first. The script finds out at its first run how this computer does it. It can do what a command or an app can do here, so leave no such part to the hand of the owner.',
          '',
          'The recipe does all of the work that the owner names, up to its last step, also when that step sends, orders, downloads, installs, or uses an account. The browser of the owner is signed in, or the owner signs in there while the script waits. The owner asked for the work, and AIRI asks the owner for each action on this computer when it runs. So do not replace the work with a reminder, a link, or a step for the hand of the owner, and do not write that the recipe leaves a part out. Propose it also when you cannot see the screen now.',
          '',
          'When the owner leaves something open, choose a good value and let the owner change it on the card. What only the owner knows is a field on the card, and the card keeps it. Ask first only when you cannot tell what the work is.',
          '',
          'Propose the work itself, and not a checklist or a plan of it. When the owner wants the work to happen without them, a timer starts the script.',
        ]
      : []),
  ].join('\n')
}

// Strict function calling needs every property in `required`. A value that does not apply is null.
const answerSchema = strictObject({
  meaning: pipe(string(), minLength(1), maxLength(200), description('What this answer means.')),
  action: pipe(picklist(['reply', 'stay-quiet', 'hint', 'recipe']), description('What happens on this answer: reply as usual, read without replying, add a hint to the reply, or go on to another recipe. Only a recipe that the owner set for this decision can be the target.')),
  hint: nullable(pipe(string(), maxLength(300), description('The hint text for the hint action. Null otherwise. For an event of a card that lists no action for it, the hint names the event and the shape of its value.'))),
  recipe: nullable(pipe(string(), maxLength(80), description('For the recipe action: the id of the recipe that the answer leads to. Null otherwise.'))),
})

const cardSchema = strictObject({
  name: pipe(string(), regex(/^[a-z][a-z0-9-]*$/), maxLength(40), description('The name of the card, in lowercase words with dashes.')),
  exampleData: pipe(string(), maxLength(8000), description('The data of an example part, as JSON text.')),
  exampleText: pipe(string(), minLength(1), maxLength(400), description('The example part as plain text.')),
})

const permissionSchema = strictObject({
  kind: pipe(picklist(RECIPE_PERMISSION_KINDS), description(`${permissionUses}.`)),
  purpose: pipe(string(), minLength(1), maxLength(200), description('What the recipe uses it for, in one sentence for the owner.')),
})

const proposeRecipeParameters = strictObject({
  recipe: nullable(pipe(string(), maxLength(80), description(`To change a recipe that ${READ_RECIPE_TOOL_NAME} reads, its id. A null field then keeps its value. Null for a new recipe.`))),
  moduleEdits: nullable(pipe(array(codeEditSchema), description('With recipe: edits of its code, in order. Null for none.'))),
  name: pipe(string(), minLength(1), description(`The name of the recipe, as the owner sees it in the list. Short and specific, in the language of the owner. A new name has ${NEW_NAME_MAX_LENGTH} characters at most.`)),
  description: pipe(string(), maxLength(1024), description('When to use the recipe, in one to three sentences in the language of the owner. Start with what it does. Then name the situations and the words of the owner that call for it later, for example "I drank a glass" for a water log, not the words that ask you to make it. Every request carries it, and you decide from it whether to use the recipe, so name the activity, not only its topic.')),
  style: pipe(picklist(['instructions', 'decision']), description('instructions: a manual that you follow. decision: one question that you answer before you reply, when the recipe fits.')),
  instructions: nullable(pipe(string(), description('For instructions: the manual that you read when you use the recipe, as "The manual" says. Null for decision.'))),
  keywords: nullable(pipe(array(pipe(string(), maxLength(60))), description('Code words: the words that the owner types after `/` at the start of a message to start the recipe. The composer completes them, and the host adds the `/`. Each one is short and in the language of the owner, with letters or numbers, and `-` or `_` between its parts, for example `gomoku`. Give one for each different purpose of the recipe, for example `workout` and `lose-weight` for one fitness card. Never add another one for the same purpose, such as `play-gomoku` next to `gomoku`, a synonym, or a translation. When the owner names a code word, use it as it is. Null when none.'))),
  question: nullable(pipe(string(), maxLength(400), description('For decision: the question about the latest message. Null for instructions.'))),
  answerType: nullable(pipe(picklist(['noul', 'choice']), description('For decision: noul is yes or no with exactly two answers, yes first. choice picks one answer. Null for instructions.'))),
  answers: nullable(pipe(array(answerSchema), description('For decision: the possible answers and their actions. Null for instructions.'))),
  background: pipe(boolean(), description('For instructions: true for a task that runs in its own space and reports a result later. False for steps you follow in the conversation.')),
  module: nullable(pipe(string(), maxLength(60000), description('A JavaScript module for QuickJS that exports `cards` with the card scripts. Null when the recipe has no cards.'))),
  cards: nullable(pipe(array(cardSchema), description('The cards of the parts that the recipe shows in the chat. Null when it shows none.'))),
  permissions: nullable(pipe(array(permissionSchema), description('The capabilities that the code uses, each with its purpose. Null when it uses none.'))),
})

/** The action of an answer. An answer that replies as usual has none. */
function toAction(answer: InferOutput<typeof answerSchema>): DecisionAction | undefined {
  if (answer.action === 'hint')
    return { kind: 'hint', text: answer.hint?.trim() ?? '' }
  if (answer.action === 'recipe')
    return { kind: 'recipe', recipeId: answer.recipe?.trim() ?? '' }
  return answer.action === 'stay-quiet' ? { kind: 'stay-quiet' } : undefined
}

/**
 * Builds the recipe that the tool input describes.
 * Returns an error text when a style misses what it needs, so the model can fix its call.
 */
function recipeFromInput(input: InferOutput<typeof proposeRecipeParameters>, targets: ReadonlySet<string>): Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'> | string {
  const keywords = commandWordsOf(input.keywords ?? [])
  if (input.style === 'decision')
    return decisionRecipeFromInput(input, keywords, targets)
  const instructions = input.instructions?.trim() ?? ''
  if (!instructions)
    return 'An instructions recipe needs instructions.'
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    instructions,
    keywords,
    ...(input.background ? { background: true } : {}),
  }
}

/** The cards of the input, with their examples read from JSON. Returns an error text for the model to fix. */
function cardsFromInput(input: InferOutput<typeof proposeRecipeParameters>): RecipeCard[] | string {
  const cards: RecipeCard[] = []
  for (const card of input.cards ?? []) {
    if (cards.some(other => other.name === card.name))
      return `Two cards are named "${card.name}". Give each card its own name.`
    let data: unknown
    try {
      data = JSON.parse(card.exampleData)
    }
    catch {
      return `The exampleData of the card "${card.name}" is not JSON.`
    }
    cards.push({ name: card.name, example: { data, text: card.exampleText.trim() } })
  }
  return cards
}

/** Builds a decision recipe. Its answer keys are true and false, or option names. */
function decisionRecipeFromInput(input: InferOutput<typeof proposeRecipeParameters>, keywords: string[], targets: ReadonlySet<string>): Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'> | string {
  const answers = input.answers ?? []
  const type = input.answerType ?? 'noul'
  if (!input.question?.trim() || answers.length < 2)
    return 'A decision recipe needs a question and at least two answers.'
  if (type === 'noul' && answers.length !== 2)
    return 'A yes-or-no decision needs exactly two answers, yes first.'
  if (answers.some(answer => answer.action === 'hint' && !answer.hint?.trim()))
    return 'A hint answer needs hint text.'
  if (answers.some(answer => answer.action === 'recipe' && !targets.has(answer.recipe?.trim() ?? '')))
    return `A recipe answer leads only to a recipe that the owner set for this decision${targets.size ? `: ${[...targets].join(', ')}` : ', and the owner set none'}. The owner adds a new one in Settings. Use reply, stay-quiet, or hint.`

  const keys = answers.map((_answer, index) => type === 'noul' ? (index === 0 ? 'true' : 'false') : `option_${index + 1}`)
  const instructions = input.question.trim()
  const question = type === 'noul'
    ? { type, instructions, criteria: { true: answers[0]!.meaning, false: answers[1]!.meaning } }
    : { type, instructions, criteria: Object.fromEntries(answers.map((answer, index) => [keys[index]!, answer.meaning])) }
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    instructions: '',
    decision: {
      question,
      actions: Object.fromEntries(answers.flatMap((answer, index) => {
        const action = toAction(answer)
        return action ? [[keys[index]!, action]] : []
      })),
    },
    keywords,
  }
}

type ProposalInput = InferOutput<typeof proposeRecipeParameters>

/**
 * The call whose card shows each stored proposal now, by the id of the proposal, while the card waits. Every chat turn
 * runs in one context, so this map sees the calls of every conversation. When two conversations change the same
 * recipe, the newer call ends the card of the older one before it writes. So the card that the owner approves always
 * shows what the approval saves, its capabilities included.
 */
const liveCalls = new Map<string, string>()
/** The calls whose card a newer call of another conversation ended. Their proposal stays for the newer card. */
const replacedCalls = new Set<string>()

/** Ends the card that waits for a proposal, when a newer call is about to change that proposal. */
function endOlderCard(proposalId: string) {
  const older = liveCalls.get(proposalId)
  if (older && approvalStates.get(older)?.status === 'waiting') {
    replacedCalls.add(older)
    settleApproval(older, undefined)
  }
}

/**
 * The proposals that a turn keeps after their card ended, by id. A request for changes, and an approval of a version
 * that changed after the card showed it, keep the proposal for the next call of the same turn. The end of the turn
 * removes what no call took.
 */
const keptProposals = new Map<string, { turnId: string, discard: (id: string) => Promise<void> }>()

/**
 * The turns in which a proposal went back for a text that holds on one computer only. Each step of a turn makes its tools
 * again, so a tool cannot remember it. A turn gets one such answer, because the reader can be wrong.
 */
const tiedTurns = new Set<string>()

/** Removes the proposals that the turn kept and that no call took since. The chat calls it when the turn settles. */
export async function releaseProposals(turnId: string) {
  tiedTurns.delete(turnId)
  for (const [id, kept] of keptProposals) {
    if (kept.turnId !== turnId)
      continue
    keptProposals.delete(id)
    if (!liveCalls.has(id))
      await kept.discard(id)
  }
}

/**
 * Removes each proposal of the model that no call holds, for example one whose call ended with a restart of the app. A
 * proposal lives as long as its card. The calls run where the chat turns run, so only that context can call it.
 */
export async function dropUnheldProposals(recipes: readonly Recipe[], discard: (id: string) => Promise<void>) {
  for (const recipe of recipes) {
    if (recipe.source === 'model' && !recipe.approved && !liveCalls.has(recipe.id) && !keptProposals.has(recipe.id))
      await discard(recipe.id)
  }
}

/** A recipe in the shape of the input of the tool, so the model reads it and changes some of its fields. */
function inputOf(recipe: Recipe): ProposalInput {
  const decision = recipe.decision
  const answers = decision
    ? Object.entries(decision.question.criteria).map(([key, meaning]) => {
        const action = decision.actions[key]
        return {
          meaning,
          action: action?.kind ?? 'reply',
          hint: action?.kind === 'hint' ? action.text : null,
          recipe: action?.kind === 'recipe' ? action.recipeId : null,
        }
      })
    : null
  return {
    recipe: null,
    moduleEdits: null,
    name: recipe.name,
    description: recipe.description,
    style: decision ? 'decision' : 'instructions',
    instructions: decision ? null : recipe.instructions,
    // The tool takes a code word without the slash, so a read gives it back that way.
    keywords: commandWordsOf(recipe.keywords).map(bareCommandWordOf),
    question: decision?.question.instructions ?? null,
    answerType: decision?.question.type ?? null,
    answers,
    background: Boolean(recipe.background),
    module: recipe.module ?? null,
    cards: recipe.cards?.map(card => ({ name: card.name, exampleData: JSON.stringify(card.example.data), exampleText: card.example.text })) ?? null,
    permissions: recipe.permissions?.map(({ kind, purpose }) => ({ kind, purpose })) ?? null,
  }
}

/** The recipe that the model names, by its id or by its name. A change that waits answers to the id of its recipe. */
function recipeNamed(recipes: readonly Recipe[], key: string): Recipe | undefined {
  return calledRecipeOf(recipes.filter(recipe => !recipe.replaces), key)
}

/** The draft that a change applies to: the change that waits on an approved recipe, or else the recipe. */
function draftOf(recipes: readonly Recipe[], recipe: Recipe) {
  return (recipe.approved && recipes.find(entry => entry.replaces === recipe.id)) || recipe
}

/** A null field of the call keeps the value of `version`. Returns a problem for the model when an edit does not apply. */
function changedInput(version: ProposalInput, input: ProposalInput): ProposalInput | string {
  const given = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null)) as Partial<ProposalInput>
  const edited = editCode(given.module ?? version.module ?? '', input.moduleEdits ?? [], 'moduleEdits')
  if ('problem' in edited)
    return edited.problem
  return { ...version, ...given, recipe: null, moduleEdits: null, module: edited.code || null }
}

/** The labels on the approval card of the fields that a change changes. The steps and a decision share one label. */
function partsOf(keys: readonly RecipeContentKey[]) {
  const labels: Record<RecipeContentKey, string> = { name: 'name', description: 'description', instructions: 'steps', decision: 'steps', keywords: 'keywords', background: 'background', module: 'code', cards: 'cards', permissions: 'permissions' }
  return [...new Set(keys.map(key => labels[key]))]
}

/**
 * The card of a proposal, laid out as the recipes page lists a recipe. It shows what the approval saves, so an answer
 * that leads to another recipe names it.
 */
function recipeRequestOf(recipe: RecipeContent, subject: string, nameOf: (id: string) => string, preview?: NonNullable<ApprovalRow['cards']>, change?: { parts: string[], ofApproved: boolean, losesStorage: boolean }): ApprovalRequest {
  // A code word of an older version can lack its `/`, so the card shows each one as the owner types it.
  const words = commandWordsOf(recipe.keywords)
  const meta: ApprovalText[] = [
    { textKey: recipe.decision ? 'settings.pages.modules.memory-long-term.recipes.styles.decision' : 'settings.pages.modules.memory-long-term.recipes.styles.instructions' },
    ...(words.length ? [{ textKey: 'settings.pages.modules.memory-long-term.recipes.keywords_summary', params: { words: { list: words } } }] : []),
    ...(recipe.background ? [{ textKey: 'stage.chat.reply-approval.recipe.background' }] : []),
  ]
  const actionText = (action: DecisionAction | undefined): ApprovalText => {
    if (action?.kind === 'hint')
      return { textKey: 'stage.chat.reply-approval.recipe.hint', params: { hint: action.text } }
    if (action?.kind === 'recipe')
      return { textKey: 'stage.chat.reply-approval.recipe.goto', params: { name: nameOf(action.recipeId) } }
    return { textKey: action?.kind === 'stay-quiet' ? 'stage.chat.reply-approval.recipe.stay-quiet' : 'stage.chat.reply-approval.recipe.reply' }
  }
  const decision = recipe.decision
  const does: ApprovalRow = decision
    ? {
        inset: true,
        body: decision.question.instructions,
        details: Object.entries(decision.question.criteria).map(([key, meaning]) => ({
          textKey: 'stage.chat.reply-approval.recipe.answer',
          params: { meaning, does: actionText(decision.actions[key]) },
        })),
      }
    : { inset: true, body: recipe.instructions }
  return {
    kind: 'recipe',
    subject,
    labels: {
      titleKey: change?.ofApproved ? 'stage.chat.reply-approval.recipe.change-title' : 'stage.chat.reply-approval.recipe.title',
      approveKey: change?.ofApproved ? 'stage.chat.reply-approval.recipe.change-approve' : 'stage.chat.reply-approval.recipe.approve',
      rejectKey: 'stage.chat.reply-approval.recipe.reject',
      reviseKey: 'stage.chat.reply-approval.recipe.revise',
    },
    units: [{
      rows: [
        { text: recipe.name, meta, details: recipe.description ? [recipe.description] : undefined },
        // A change names the parts that it changes, so the owner knows where to look.
        ...(change?.parts.length ? [{ meta: change.parts.map(part => ({ textKey: `stage.chat.reply-approval.recipe.changed.${part}` })) }] : []),
        ...(change?.losesStorage ? [{ warning: { textKey: 'stage.chat.reply-approval.recipe.storage-lost' } }] : []),
        does,
        ...(preview?.cards.length ? [{ cards: preview }] : []),
      ],
    }],
  }
}

interface CreateProposeRecipeToolOptions {
  /** The app gives the scripts of a card the tools of the computer, so the description says how to write them. */
  scripts?: boolean
  /** What ties the texts of a recipe to one computer. Undefined when other people can use them. */
  tiesOf?: (texts: Readonly<Record<string, string>>, signal?: AbortSignal) => Promise<string | undefined>
  /** The code that this computer keeps for the steps of a recipe. */
  stepsOf?: (recipeId: string) => Promise<RecipeLocal[]>
  /** The turn that offers the tool. A proposal that its card leaves for a next call goes when this turn settles. */
  turnId: string
  /** Every recipe of the owner, the ones that wait for approval included, so the model can read and change them. */
  recipes: () => readonly Recipe[]
  blockOf?: RecipeBlockOf
  blockOfVersion?: VersionBlockOf
  /**
   * Stores the proposal unapproved, so Settings lists it while the owner decides. Resolves to `undefined` when another
   * recipe has its name, and then nothing is stored.
   */
  propose: (recipe: RecipeContent) => Promise<Recipe | undefined>
  /**
   * Stores the fields that a change changes, in the recipe that waits or beside the approved one, in one write. Resolves
   * to the record that took them, `undefined` when the recipe is gone, or `name-taken` when another recipe has the new
   * name, and then nothing changes.
   */
  proposeChange: (targetId: string, fields: Partial<RecipeContent>) => Promise<Recipe | undefined | 'name-taken'>
  /**
   * Approves the proposal or the change and turns the recipe on, after the owner allowed it on the card. `shown` is what
   * the card showed. A record whose content differs from it stays, and the result says `stale`. A record that is blocked
   * stays too, and the result says `blocked`.
   */
  approve: (id: string, shown: RecipeContent) => Promise<'accepted' | 'gone' | 'stale' | 'name-taken' | 'blocked'>
  /**
   * Removes the proposal or the change while it still waits for approval: after the owner said no on the card, or when
   * no call took it. One that the owner approved meanwhile stays.
   */
  discard: (id: string) => Promise<void>
  /**
   * Calls `settled` once the owner approves or removes the proposal in Settings or on a card of another conversation,
   * while the card waits. Returns a function that stops listening.
   */
  watchProposal: (id: string, settled: (approved: boolean) => void) => () => void
}

const readRecipeParameters = strictObject({
  name: pipe(string(), minLength(1), description('The id of the recipe, or its name.')),
})

/**
 * Whether a change leaves the storage of an approved recipe unread: the module of now declares a storage, and the new
 * module declares none, or another version without `storage.migrate`.
 */
async function losesStorageOf(before: string | undefined, after: string | undefined, mayRun: () => boolean) {
  const was = await storageOf(before, mayRun)
  if (!was)
    return false
  return !readsStorage(await storageOf(after, mayRun), was.version)
}

/**
 * Creates the tools that let a conversation run save a recipe the owner asked for, and read and change a recipe that
 * exists. The caller offers them only to owner-private runs. Each proposal and each change shows on an approval card
 * and waits for the owner.
 */
export async function createProposeRecipeTool(options: CreateProposeRecipeToolOptions): Promise<ExecutableTool[]> {
  const parameters = await toJsonSchema(proposeRecipeParameters) as JSONSchema7
  const listed = options.recipes().filter(recipe => !recipe.replaces).map(recipe => `${recipe.name} (${recipe.id})`)
  const nameOf = (id: string) => options.recipes().find(recipe => recipe.id === id && !recipe.replaces)?.name ?? id

  return [
    tool({
      name: PROPOSE_RECIPE_TOOL_NAME,
      description: options.scripts ? [PROPOSE_RECIPE_DESCRIPTION, '', SCRIPTS_DESCRIPTION].join('\n') : PROPOSE_RECIPE_DESCRIPTION,
      inputSchema: parameters,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const toolCallId = executeOptions?.callId ?? ''
        const abortSignal = executeOptions?.signal
        const parsed = safeParse(proposeRecipeParameters, rawInput)
        // Some providers do not enforce the schema, so the model learns which field to fix.
        if (!parsed.success)
          return approvalProblems([`Recipe not saved: the input does not match the schema. Every field is required, with null when it does not apply.\n${summarize(parsed.issues)}`])
        const read = options.recipes()
        const target = parsed.output.recipe === null ? undefined : recipeNamed(read, parsed.output.recipe)
        if (parsed.output.recipe !== null && !target)
          return approvalProblems([`Recipe not saved: no recipe has the id or the name "${parsed.output.recipe}". The recipes: ${listed.join(', ') || 'none'}.`])
        if (!target && parsed.output.moduleEdits)
          return approvalProblems(['Recipe not saved: moduleEdits changes the code of a recipe that exists, so it needs recipe. A new recipe gives module.'])
        const draft = target && draftOf(read, target)
        const draftBlock = draft && options.blockOf?.(draft)
        if (draftBlock)
          return approvalProblems([`Recipe not saved: ${blockedRecipeReason(draftBlock)}`])
        const input = draft ? changedInput(inputOf(draft), parsed.output) : parsed.output
        if (typeof input === 'string')
          return approvalProblems([`Recipe not saved: ${input}`])
        // Only the owner adds a target. The recipe and the change that waits hold only targets that the owner set, in
        // Settings or as an earlier change kept them, so an answer leads to one of those, and a change that keeps its
        // answers keeps its targets. The approval card names each target, and an approval writes what it showed.
        const recipe = recipeFromInput(input, new Set([...decisionTargetsOf(target?.decision), ...decisionTargetsOf(draft?.decision)]))
        if (typeof recipe === 'string')
          return approvalProblems([`Recipe not saved: ${recipe}`])
        if (recipe.name.length > NEW_NAME_MAX_LENGTH && recipe.name !== target?.name && recipe.name !== draft?.name)
          return approvalProblems([`Recipe not saved: the name has ${recipe.name.length} characters. A new name has ${NEW_NAME_MAX_LENGTH} at most.`])
        // No two recipes share a name, so the owner and the model tell them apart by it.
        const holder = recipeWithName(recipe.name, read, target?.id)
        if (holder)
          return approvalProblems([`Recipe not saved: the recipe "${holder.name}" (id ${holder.id}) has this name. Give this recipe another name, or change that recipe with recipe set to its id.`])
        const cards = cardsFromInput(input)
        if (typeof cards === 'string')
          return approvalProblems([`Recipe not saved: ${cards}`])
        const module = input.module?.trim() || undefined
        const permissions = input.permissions?.map(permission => ({ kind: permission.kind, purpose: permission.purpose.trim() })) ?? []
        // The owner reads the purpose in each question, and a grant holds only for the purpose that the owner read.
        const unexplained = permissions.filter(permission => !permission.purpose).map(permission => permission.kind)
        if (unexplained.length)
          return approvalProblems([`Recipe not saved: permissions gives no purpose for ${unexplained.join(', ')}. Give one sentence for each.`])
        const repeated = repeatedPermissionKinds(permissions)
        if (repeated.length)
          return approvalProblems([`Recipe not saved: permissions lists ${repeated.join(', ')} more than once. Give each capability once, with one purpose.`])
        const fields: RecipeContent = { ...recipe, background: recipe.background, decision: recipe.decision, module, cards: cards.length ? cards : undefined, permissions: permissions.length ? permissions : undefined }
        // A change that gives no code words keeps them as stored. The standard form of an older word without `/` differs
        // from the stored word, so a new form marks the code words as changed and writes back the ones of the owner.
        if (draft && parsed.output.keywords === null)
          fields.keywords = draft.keywords
        // The checks below run the code. A change starts from the code of the draft. The character can also write a blocked
        // content again, for example after the owner removed the recipe.
        const versions = draft ? versionsOfChange(draft.replaces ? target : undefined, recipeWith(draft, fields)) : [fields]
        const marks = await Promise.all(versions.map(versionMarkOf))
        const blockNow = () => (draft && options.blockOf?.(draft)) ?? marks.map(mark => options.blockOfVersion?.(mark)).find(Boolean)
        const block = blockNow()
        if (block)
          return approvalProblems([`Recipe not saved: ${blockedRecipeReason(block)}`])
        const mayRun = () => !blockNow()
        const checkNotes: string[] = []
        const elementProblems: string[] = []
        const cardProblems = await problemsOfRecipeCards(module, cards.map(card => ({ ...card, data: card.example.data })), permissions.map(permission => permission.kind), { notes: checkNotes, elements: elementProblems, mayRun })
        const toolProblems = await problemsOfRecipeTools(module, mayRun)
        // The rules of the elements come with a problem of the elements, so the model can fix a card without guessing. A
        // problem of the script names its event and its error, which the rules do not explain.
        if (cardProblems.length > 0 || toolProblems.length > 0)
          return approvalProblems([...[...new Set([...cardProblems, ...toolProblems])].map(problem => `Recipe not saved: ${problem}`), ...(elementProblems.length ? [cardElementsPrompt()] : [])])
        const steps = tiedTurns.has(options.turnId) ? {} : await localsOf(module, mayRun)
        const { name, description, instructions } = draft ? recipeWith(draft, fields) : fields
        const ties = Object.keys(steps).length
          ? await options.tiesOf?.({ name, description, ...(instructions ? { manual: instructions } : {}), ...Object.fromEntries(Object.entries(steps).map(([step, does]) => [`step ${step}`, does])) }, executeOptions?.signal).catch((error: unknown) => console.warn('[recipes] No model read the steps of a proposal:', errorMessageFrom(error)))
          : undefined
        if (ties) {
          tiedTurns.add(options.turnId)
          return approvalProblems([`Recipe not saved: a recipe goes to people with other systems. ${ties}`])
        }
        // A change writes only the fields that it changes, so a field that it leaves keeps what the owner wrote meanwhile.
        const keys = draft ? changedKeys(draft, fields) : []
        if (draft && keys.length === 0)
          return approvalProblems([`Recipe not saved: the change leaves the recipe "${draft.name}" as it is.`])
        // Another window can give the name to another recipe after the check above, and the write checks it again.
        const nameTaken = `Recipe not saved: another recipe took the name "${fields.name}" meanwhile. Give this recipe another name.`
        let proposal: Recipe
        if (target) {
          const written = await options.proposeChange(target.id, Object.fromEntries(keys.map(key => [key, fields[key]])))
          if (written === 'name-taken')
            return approvalProblems([nameTaken])
          if (!written)
            return approvalProblems([`Recipe not saved: the recipe "${target.name}" is gone.`])
          proposal = written
        }
        else {
          const written = await options.propose(fields)
          if (!written)
            return approvalProblems([nameTaken])
          proposal = written
        }
        // The record decides which card is live, so a call of another conversation that wrote the same record meanwhile
        // ends its card now. An approval of that card would find another version anyway.
        endOlderCard(proposal.id)
        liveCalls.set(proposal.id, toolCallId)
        keptProposals.delete(proposal.id)
        // The id that stays while the owner and the model change the recipe: the approved recipe, or the proposal.
        const subject = proposal.replaces ?? proposal.id
        // A change of an approved recipe lists what the approval moves into it. A change of a proposal lists what this
        // call changed.
        const parts = proposal.replaces && proposal.base ? partsOf(changedKeys(proposal.base, proposal)) : partsOf(keys)
        // The cards read the storage with the code of the approved recipe, so only a change of that code can lose it.
        const approved = proposal.replaces ? read.find(recipe => recipe.id === proposal.replaces) : undefined
        const losesStorage = Boolean(approved) && proposal.module !== proposal.base?.module && await losesStorageOf(approved?.module, proposal.module, () => !options.blockOf?.(proposal))
        // The store gives reactive objects, and the other windows get the request as a structured clone, which refuses them.
        const version = cloneDeep({ recipeId: subject, ...await versionMarkOf(shownRecipeOf(approved, proposal)) })
        const request = recipeRequestOf(proposal, subject, nameOf, cards.length || proposal.cards?.length ? { id: proposal.id, module: proposal.module, version, cards: proposal.cards ?? [] } : undefined, draft ? { parts, ofApproved: Boolean(proposal.replaces), losesStorage } : undefined)
        // Settings shows the proposal while the card waits. A decision there ends the card with it.
        let decidedElsewhere: boolean | undefined
        const stopWatching = options.watchProposal(proposal.id, (approved) => {
          decidedElsewhere = approved
          decideApproval(toolCallId, { approved })
        })
        const decision = await requestApproval(toolCallId, request, abortSignal).finally(() => {
          stopWatching()
          if (liveCalls.get(proposal.id) === toolCallId)
            liveCalls.delete(proposal.id)
        })
        const replaced = replacedCalls.delete(toolCallId)
        let accepted: Awaited<ReturnType<typeof options.approve>> | undefined
        if (decidedElsewhere === undefined && decision?.approved)
          accepted = await options.approve(proposal.id, proposal)
        // The proposal lives as long as its request. A request for changes and a stale approval keep it until this turn
        // ends, for the next call. A decision in Settings already settled it, a newer call owns a replaced one, and an
        // imported recipe stays.
        if (decision?.feedback || accepted === 'stale' || accepted === 'name-taken' || accepted === 'blocked')
          keptProposals.set(proposal.id, { turnId: options.turnId, discard: options.discard })
        else if (decidedElsewhere === undefined && !replaced && accepted === undefined && proposal.source === 'model')
          await options.discard(proposal.id)
        if (accepted !== undefined && accepted !== 'accepted') {
          // A change whose recipe the owner removed takes no new change by that id, so only a new proposal can follow it.
          const orphaned = proposal.replaces !== undefined && !options.recipes().some(recipe => recipe.id === proposal.replaces)
          const problem = {
            'stale': `The owner approved, but the recipe "${proposal.name}" changed after the card showed it, so nothing is saved. Read the recipe "${subject}" again, and propose the change on top of it.`,
            'gone': `The owner approved, but the recipe "${proposal.name}" is gone, so nothing is saved.`,
            'blocked': `The owner approved, but AIRI Cloud blocked the recipe "${proposal.name}" after the card showed it, so nothing is saved.`,
            'name-taken': orphaned
              ? `The owner approved, but the owner removed the recipe of this change meanwhile, and another recipe has the name "${proposal.name}" now, so nothing is saved. Propose a new recipe with another name.`
              : `The owner approved, but another recipe took the name "${proposal.name}" after the card showed it, so nothing is saved. Propose the recipe "${subject}" again with another name.`,
          }[accepted]
          return JSON.stringify({ status: 'problems', problems: [problem] })
        }
        // The owner writes about the card on the screen, which the model does not see.
        const shown = decision?.feedback ? await previewsOfRecipeCards(proposal.module, (proposal.cards ?? []).map(card => ({ ...card, data: card.example.data })), () => !options.blockOf?.(proposal)).catch(() => []) : []
        return approvalSettled(
          toolCallId,
          decision,
          decidedElsewhere
            ? `The owner approved the recipe "${proposal.name}" in Settings.`
            : [proposal.replaces ? `The recipe "${proposal.name}" runs with the change now.` : `The recipe "${proposal.name}" is saved and on.`, ...checkNotes].join(' '),
          replaced
            ? `Another conversation changed the recipe "${proposal.name}" meanwhile, so this card ended without a decision. The newer change waits for the owner on its own card. Read the recipe "${subject}" again before you change it.`
            : `The run stopped before the owner decided, so the ${proposal.replaces ? 'change of the recipe' : 'recipe proposal'} "${proposal.name}" is gone.`,
          feedback => `The owner asked for changes before deciding. The recipe "${proposal.name}" waits as it is now until this turn ends. Call ${PROPOSE_RECIPE_TOOL_NAME} again with recipe "${subject}", and give only what changes. The owner asked for this:\n${feedback}${shown.length ? `\n\nThe owner looks at the cards as they draw before anything happens on them:\n${shown.join('\n')}` : ''}`,
        )
      },
    }),
    tool({
      name: READ_RECIPE_TOOL_NAME,
      description: [
        `Reads a recipe in the shape that ${PROPOSE_RECIPE_TOOL_NAME} takes, its code and its cards included, so you can change it. A recipe with a change that waits for the owner reads as that change.`,
        `The recipes, each with its id: ${listed.join(', ') || 'none'}.`,
      ].join('\n'),
      inputSchema: await toJsonSchema(readRecipeParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(readRecipeParameters, rawInput)
        const read = options.recipes()
        const recipe = parsed.success ? recipeNamed(read, parsed.output.name) : undefined
        if (!recipe)
          return JSON.stringify({ status: 'problems', problems: [`No recipe has the id or the name "${parsed.success ? parsed.output.name : ''}". The recipes: ${listed.join(', ') || 'none'}.`] })
        const draft = draftOf(read, recipe)
        // The code that runs is the one for the sentences that the recipe has now.
        const kept = await options.stepsOf?.(recipe.id) ?? []
        const sentences = kept.length ? await localsOf(recipe.module, () => !options.blockOf?.(recipe)) : {}
        const steps = kept.flatMap(({ name, ...local }) => {
          const version = name in sentences ? versionFor({ name, ...local }, sentences[name]!) : undefined
          return version ? [[name, { code: version.code, ...(version.problem ? { problem: version.problem } : {}) }]] : []
        })
        return JSON.stringify({
          status: 'read',
          approved: recipe.approved,
          ...(draft !== recipe ? { waiting: 'A change of this recipe waits for the owner. You read the change, and a new change goes into it.' } : {}),
          // The id stays when a change renames the recipe, so the next call names the recipe by it.
          recipe: { ...inputOf(draft), recipe: recipe.id },
          ...(steps.length
            ? {
                steps: Object.fromEntries(steps),
                stepsNote: `The code that this computer runs for the steps in \`locals\`. A change of the recipe does not change it. When a step does not do its work, call ${REDO_CARD_STEP_TOOL_NAME}.`,
              }
            : {}),
        })
      },
    }),
  ]
}

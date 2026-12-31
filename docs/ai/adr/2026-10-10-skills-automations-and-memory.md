# Recipes, automations, and long-term memory

Status: Accepted

## Context

The chat has one conversation per character. It has no reusable steps, no memory across sessions, and no way to act without an owner message.
External modules, such as a Discord bot, send input into the owner's conversation and read the owner's context.

## Decision

AIRI keeps one main conversation agent per persona. Recipes and memory extend that agent. Background tasks work beside it.

### Recipes

A recipe holds steps that the character can use again.

- The `builtIn_useRecipe` tool description lists the recipes that the turn can start, by name, id, and purpose. Steps never appear in the list.
- When a recipe fits, the model calls the tool with the id of the recipe. The tool returns the steps, and the model follows them in the same turn and in later turns.
- The owner starts a recipe with one of its code words at the start of a message, and the composer completes the code words. A code word is `/` and letters, numbers, `-`, or `_`. A word of an older version without `/` reads as one with it. The steps are stored with that message, so later requests keep them without another tool call. A code word later in a message starts nothing.
- Recipes can share a code word. A pick in the `/` menu binds its recipe to the draft by id, and after a shared code word it writes the name of the recipe, for example `/gomoku Gomoku Pro`. The send, a voice message, a retry, and a move of the draft to another chat window carry the pick. The host starts the picked recipe while it can start and the code word is still its own, and starts none when the pick no longer holds. The message keeps the id of the recipe that its code word named in `commandRecipeId`, also when the recipe did not start, so a retry names the same recipe and no other recipe takes its place. Without a pick, the name after a shared code word decides. The composer sends no shared code word that names no recipe, and only a pick of the owner names one, so list order never picks.
- No two recipes share a name, without letter case and outer spaces, so the owner and the model tell recipes apart by it. The edit page and `builtIn_proposeRecipe` refuse a name that another recipe has. Each write that gives a recipe a name checks it again in the write lock, so a name that another window took meanwhile saves nothing: an add, a save, a change of a recipe that waits for its first approval, and an approval. A change of an approved recipe carries the name of that recipe, so only its approval checks the new name. A recipe file that comes in with a taken name takes the next free name in that lock, for example `Water 2`. Each load of the recipes renames a recipe that the account sync, a conflict copy, or a restored backup brought with a name that another recipe has. The recipe made first keeps the name, and each other one takes a number that no recipe has.
- The host keeps three jobs apart. Resolution finds the recipe id from a code word, a pick, or a tool call. Loading writes the manual of a recipe in one place for every way to start it: a code word, the recipe tool, an answer of a decision, and a background task. The host decides for each turn which recipes it can start and judge, and the recipe list, the recipe tool, and the judgment tool read that one scope.
- The description of a recipe says what it does and when to use it, in the words of the owner. The model reads it every turn to choose a recipe on its own.
- The steps of a recipe are its manual: the owner reads it on the recipes page, and the model reads it when it uses the recipe. For a recipe with cards, the host adds what it reads from the code of the cards: their example data, their actions, the tools of the module, and whether the cards keep a storage. The manual says what these mean, so the model never guesses them.
- A request of any kind becomes a recipe of the same shape: a few words, a long text, or instructions written for another assistant, such as a skill file. The recipe takes every requirement of the request in plain sentences, and cards when the use changes a state. AIRI keeps no outside format.
- A recipe marked `background` runs a task in its own hidden session. The task message carries the manual, so the manual stays in the context of the task. Its result reaches the conversation later as a notice.
- Every recipe run can use every registered tool, computer use included. The owner approved the recipe, or asked for the run.
- IndexedDB keeps the recipes on the device, one record for each recipe, in the order of addition. A removal leaves a tombstone. After a change, the other windows read the recipes again.
- A change writes only its own fields onto the stored record, so it keeps the other fields and never brings back a removed recipe. A send waits until the window has read the recipes, so its command finds them.
- The history of an approved recipe keeps what the recipe did over time. Each entry holds the complete content, its time, and its origin. An origin is the owner, the character, a recipe file, another device, a backup, or a return to an earlier entry. A switch, a grant, and a place in the list add no entry. A recipe keeps its last 50 entries.
- A return to an entry adds its content as a new entry, so the later entries stay. A capability keeps its grant while its kind and purpose stay the same.
- The history page compares each entry with the one before it, and the oldest entry with the recipe of now. It shows only the parts that differ. The change of the character that waits for approval shows there first, compared with the recipe of now.
- A backup of the module settings puts its recipes back and keeps the recipes that it lacks. The grants of capabilities and the session lanes stay on the device, so a backup carries none.
- A recipe that a backup turns on starts a new turn of its cards, as a press of the switch does. A proposal in a backup never takes the place of a recipe that the owner approved since.
- The history stays on the device. The field history of the account also counts switches and grants, and an owner without an account has none.

### Decisions

- A decision recipe asks one question with a yes-or-no or a choice answer. The model uses it when its description fits, and the owner starts it with one of its code words.
- The main model answers through `builtIn_judge` in the same turn, with the id of the recipe. The text of a question gives the question and the answers only, never what each answer leads to. The host makes the text and the version that it records from one copy of the decision, for the code word, the recipe tool, the next question of an answer, and a question asked again.
- For each send, the host records the decisions whose questions the model reads, with the actions of their answers. A message that invokes a decision with a code word stores that version, and so does the result of a tool call that shows a question: the recipe tool, the next question of an answer, and a question asked again. Only the host reads that record of a result, and no request carries it. The messages that the model requests carry give the record, after a retry or the context window cut them: for each recipe, the latest version in their order, whichever way it came. A question that a tool shows counts once a model request carries the result of its call. A provider can use one call id in two steps, so each result keeps only the questions of its own call. So an answer in the same step as its question, or to a question that the cut removed, goes back to the model. An answer counts only while the recipe keeps the recorded question and actions. Otherwise the question goes back to the model, and the chat shows that it was asked again.
- An answer of a decision can lead to another recipe. Only the owner adds such a target, in Settings. `builtIn_readRecipe` reads the targets of a decision, so a change of the model reads each one as the action `recipe` with its id, and can keep it, move it to another answer, or drop it. A read is no right to add one: a change uses only the targets that the recipe and its waiting change hold, which the owner set. The approval card names each target, so an approval writes what the owner saw.
- A notice turn answers no message of the owner, so it judges no question, and its recipe tool loads no decision.
- The model always picks one answer. A judgment has no confidence and no unsure answer.
- Code runs the action of the chosen answer: reply as usual, read without replying, add a hint, or use another recipe.

### Automations

- A recipe acts without a message of the owner through its cards. The script of a card sets its next `wake` from the clock and its state, without a model call. It calls the model only with `ask` or `report`, and its report goes to the conversation that shows the card. `2026-12-15-bubble-cards.md` describes the wakes.
- A repeat that the owner asks for becomes a proposal. The model can also propose a recipe with `builtIn_proposeRecipe`. Each proposal waits for one owner approval.
- In the owner's own chat, the call shows the proposal on an approval card and waits. Approve saves and turns it on, and reject removes it. A proposal that nobody decided on waits in Settings.

### Background tasks

- Each background task runs in a new hidden session. It never resends the main conversation.
- Tasks run at the same time, each in its own session. Owner input never waits for them.
- Every background start of a message goes through one function: the code word, the answer of a decision, and the recipe tool. A start of the message reports that the task runs when any earlier start of the recipe for the message started. A start of the recipe tool finds only the start of the message, so the model can run several tasks of its own. A start that failed can run again. Each send keeps its own list of starts, and a start joins the list before it waits for an earlier one, so two starts at the same moment never both run.
- It has no voice. The session keeps its status: running, done, failed, or interrupted. The chat lists open tasks and the latest results. Only the three newest finished tasks keep their sessions, and dismissing a task deletes its session.
- The owner can stop a running task. A stopped task reports no result and shows as interrupted. A new leader marks the running tasks of an earlier leader as interrupted.
- When it ends, the main agent gets a notice with the whole result and decides what to say, or says nothing.
- History keeps the notice, marked with its source, so later turns still know the result. Requests and the chat never show it as owner speech.
- A notice and the reply to it never sync to the cloud, because the cloud chat cannot mark a notice.

### Long-term memory

- Memory is an index plus one entry per fact. The index lists every entry by its id and description, and joins the identity at the start of each run.
- The store makes a UUIDv7 id when it adds an entry. A write with the id of the card's own entry changes that entry. A write without an id adds an entry.
- IndexedDB keeps the entries on the device, one record for each entry. A removal leaves a tombstone. After a change, the other windows read the entries again.
- A write reads the stored entry inside one lock for all windows, so a window that has not read a removal or a make-general never undoes it. A send waits until the window has read the entries.
- The run reads, writes, and forgets entries with memory tools. It needs no approval.
- A new entry belongs to the character card of the run. Other cards do not read it.
- The owner can make an entry general in Settings. Every card then reads it in addition to its own entries. A run cannot change or forget a general entry by itself.
- In the owner's own chat, a run can ask for two changes. `builtIn_shareMemory` makes some of its own entries general. `builtIn_changeGeneralMemory` rewrites, merges, or forgets general entries.
- Each such call shows an approval card in the reply and waits. The tool makes the change only after the owner approves, and its result tells the model the decision. No message of the owner is sent.
- The approval card is part of the chat. The reply card and tool card settings do not hide it.
- Settings lists the entries grouped by card. A switch turns long-term memory off, and then no memory reaches a prompt.
- Deleting all data also deletes memories and recipes.

### Identity

- Each run reads the identity of its session's persona when it starts. Sessions store no system snapshot, so a card edit reaches the next run.

### Scenes and routing

- An external scene, for example a Discord channel, names a binding. The host keeps one persistent session for each binding.
- Scene sessions and background task sessions stay on this device. Cloud chats carry no bindings or task status.

### Speech

- Replies to the owner's sessions speak, also when a module that speaks for the owner sent the input. Scene replies and background tasks stay silent.

## Implementation boundaries

`core-agent` owns runtime policy and portable types: recipes and decisions.
`stage-ui` connects storage, providers, tools, and chat surfaces.
The context that runs the chat turns also runs background tasks and the cards of recipes. Other windows read state.
Recipes and memory live under long-term memory in Settings.

## Validation

Deterministic tests cover recipes, decisions, the proposal tool, scene routing, and the chat contract.
Browser tests cover the recipe editor, background tasks, the chat history, and the session store.

## Open work

- Live checks with real models, Discord, and speech are not verified.
- Scene privacy: chat output reaches every connected module, and a scene prompt reads every shared context.
- A skill becomes code that the model writes and a QuickJS sandbox runs. The owner sees it as a card with the model's description, and can only delete it.

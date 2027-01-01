import type { CardNode } from './card-node'
import type { StoredRecipeValue } from './card-storage'
import type { CardAction, CardEvent, CardRunning, CardScript, CardStorageDeclaration } from './script'

import { errorMessageFrom } from '@moeru/std'
import { isEqual } from 'es-toolkit'

import { recipeToolName, recipeToolPrefix, TOOL_NAME_MAX } from '../../tools/recipe-tools'
import { SEARCH_ICONS_TOOL_NAME } from '../../tools/search-icons'
import { hasTablerIcon } from '../tabler-icons'
import { readCardNode } from './card-node'
import { readStored } from './card-storage'
import { actionEvent, wakeTimeOf } from './script'

/** Whether an effect gives a new value: a value that it sets, other than the one before. */
function changes(next: unknown, before: unknown) {
  return next !== undefined && JSON.stringify(next) !== JSON.stringify(before)
}

/**
 * A card whose events wake each other runs at most this many different events of its elements and its timers in a
 * check. Each action that `actions` lists runs, because the list is finite and the model sends each one.
 */
const MAX_CHECKED_EVENTS = 64

/**
 * The effects whose answer comes back to the card as an event. An ended card takes no events, so the same event cannot
 * also end it.
 */
const ANSWERED_EFFECTS = [['ask', 'an ask'], ['fetch', 'a fetch'], ['open', 'an open'], ['save', 'a save with a name'], ['wake', 'a wake']] as const

/** The events that the elements of a card send, made up in the shapes that the host sends, so the check can run `on`. */
function eventsOf(node: CardNode, events: CardEvent[] = []): CardEvent[] {
  if (typeof node === 'string')
    return events
  if (node.events.press)
    events.push({ name: node.events.press, value: node.value })
  if (node.events.drag)
    events.push({ name: node.events.drag, value: { phase: 'move', dx: 4, dy: 3 } }, { name: node.events.drag, value: { phase: 'end' } })
  if (node.events.zoom)
    events.push({ name: node.events.zoom, value: { phase: 'move', scale: 1.1 } }, { name: node.events.zoom, value: { phase: 'end' } })
  // A field sends its text. The check sends the text that the field shows, which a field of every type can hold.
  if (node.events.input)
    events.push({ name: node.events.input, value: node.attrs.value ?? '' })
  for (const child of node.children)
    eventsOf(child, events)
  return events
}

/** The icon names of a card, which must be Tabler names, as an unknown name draws an empty square. */
function iconsOf(node: CardNode, names = new Set<string>()): Set<string> {
  if (typeof node === 'string')
    return names
  if (node.tag === 'card' && node.attrs.icon)
    names.add(node.attrs.icon)
  if (node.tag === 'icon' && node.attrs.name)
    names.add(node.attrs.name)
  for (const child of node.children)
    iconsOf(child, names)
  return names
}

/**
 * Loads a module for a check, runs `use` on it, and frees it. A module that does not load, or that `mayRun` refuses (see
 * `CardScript.load`), gives what `failed` makes.
 */
async function withModule<T>(module: string, mayRun: () => boolean, use: (script: CardScript) => T | Promise<T>, failed: (message: string) => T): Promise<T> {
  let script: CardScript
  try {
    const { CardScript } = await import('./script')
    script = await CardScript.load(module, 'recipe-check.js', mayRun)
  }
  catch (error) {
    return failed(`The module does not load: ${errorMessageFrom(error) ?? 'unknown error'}`)
  }
  try {
    return await use(script)
  }
  finally {
    script.dispose()
  }
}

/**
 * A card as a part of it draws now: what keeps it from drawing, and the actions that it lists, both from the same data,
 * state, and storage. The actions also read the scripts that run now. The actions only tell the model what the card takes, so a problem of the actions goes to
 * `advice`, and the card still draws. `script` must stay loaded until this returns.
 */
export function readCardNow(script: CardScript, card: string, data: unknown, state: unknown, stored: unknown, running?: CardRunning): { problems: string[], advice: string[], actions: CardAction[] } {
  const view = script.explainView(data, state, card, stored)
  if ('problem' in view)
    return { problems: [`Card "${card}": ${view.problem}`], advice: [], actions: [] }
  const problems = readCardNode(view.value, 'check').problems.map(problem => `Card "${card}": ${problem}`)
  const listed = script.explainActions(data, state, card, stored, running)
  if ('problem' in listed)
    return { problems, advice: [`Card "${card}": ${listed.problem}`], actions: [] }
  return { problems, advice: listed.notes.map(note => `Card "${card}": ${note}`), actions: listed.actions }
}

/** A card of a recipe, with the data of the part to check it on. */
export interface RecipeCardCheck {
  name: string
  data: unknown
}

/** The patterns of a module that a second backslash breaks, for example `/^\\\\d{4}$/`, which looks for a backslash in the text. */
function doubledPatternsOf(source: string) {
  const patterns = source.matchAll(/(?<=[=(,:!&|?[{;\s])\/(?![/*])(?:[^/\\\n]|\\.)*\\\\[bdsw](?:[^/\\\n]|\\.)*\//gi)
  return [...new Set([...patterns].map(match => match[0]))]
    .map(pattern => `The pattern \`${pattern}\` has two backslashes before a letter, so it looks for a backslash in the text. Write one backslash, or \`[\\\\]\` to look for a backslash.`)
}

/**
 * What keeps the code of a step of this computer from a run. The module loads here without a tool, and its function does
 * not run.
 */
export async function problemsOfStepCode(code: string): Promise<string[]> {
  const { exportTypeOf } = await import('./script')
  const problems = doubledPatternsOf(code)
  try {
    if (await exportTypeOf(code, 'step.js', 'default') !== 'function')
      problems.push('The code exports no default function.')
  }
  catch (error) {
    problems.push(`The code does not load: ${errorMessageFrom(error) ?? 'unknown error'}`)
  }
  return problems
}

/** What a module contains when it uses a capability. A module without it has no use. */
const CAPABILITY_MARKS: Readonly<Record<string, RegExp>> = {
  model: /\bask\b/,
  network: /\bfetch\b/,
  files: /\bfiles\s*\.|\b(?:open|save)\s*[:,}]/,
  timers: /\bwake\b/,
  tools: /\blocal\b/,
}

/**
 * What keeps the cards of a recipe from drawing parts with the given data. The module must load, the `view` of each card
 * script must return elements that the host draws in full, and `on` must take every event that the elements and the
 * actions of the card name. An effect that uses a capability needs the capability in `capabilities`. The model reads
 * the problems and fixes the cards or the data.
 *
 * A part has no state when a tool makes it. Each element and each action is a way into the card, so each one runs from
 * the state `null` and the storage `stored`, as the first event of a new part does. Only the events that follow from
 * it, a wake that it sets and the end of a gesture, read what it left.
 *
 * With `advice`, the check runs for a part that a recipe shows. The findings that a recipe can meet only by a change of
 * its code go to `advice` instead of the problems, because an approved recipe still draws and needs a change, not a
 * stop: a key that is no effect, an action whose example changes nothing, an end beside an effect whose answer comes
 * back, a repeating timer without `timers` or `every`, and a timer whose stop leaves the state as it is.
 *
 * `notes` takes the note that the check left events unchecked, which never keeps a recipe from saving. Without it, the
 * note goes to `advice`. `elements` takes the problems of the elements that a view returns, besides the problems, so the
 * caller can give the rules of the elements with them.
 */
export async function problemsOfRecipeCards(module: string | undefined, cards: readonly RecipeCardCheck[], capabilities: readonly string[], options: { mayRun: () => boolean, advice?: string[], notes?: string[], elements?: string[], stored?: unknown }): Promise<string[]> {
  if (cards.length === 0)
    return []
  if (!module)
    return cards.map(card => `The card "${card.name}" needs a module that exports \`cards.${card.name}\`.`)
  return withModule(module, options.mayRun, async (script) => {
    const problems: string[] = []
    const proposalOnly = options.advice ?? problems
    const start = script.start()
    if (start && !cards.some(card => card.name === start.card))
      problems.push(`\`start\` names the card "${start.card}", which the recipe does not have. Its cards are: ${cards.map(card => card.name).join(', ')}.`)
    // Only scripts get these helpers. Another card can name a function of its own `local`.
    const scripts = script.typeOf(['runs']) === 'object' ? module : ''
    if (/\bfiles\.(?:write|read)\(/.test(scripts) && !capabilities.includes('files'))
      problems.push('A script uses the folder of the recipe, so the recipe must declare the capability "files" in permissions, with its purpose.')
    if (/\blocal\(/.test(scripts) && !capabilities.includes('tools'))
      problems.push('A script does a step of this computer with `local`, so the recipe must declare the capability "tools" in permissions, with its purpose.')
    // The owner reads the permissions as what the recipe does, so each one has a use in the code.
    for (const capability of capabilities) {
      if (CAPABILITY_MARKS[capability]?.test(module) === false)
        proposalOnly.push(`permissions declares "${capability}", and the code has no use of it. Remove it.`)
    }
    // The cards then say that they remember a value, and the next card starts empty.
    if (script.storage() && !/\bstore\s*[:,}]/.test(module))
      problems.push('The module exports `storage`, and no event returns `store`, so the recipe keeps nothing. Return `store` in the event that changes a value to keep, or remove `storage`.')
    // A script does not run here, so a pattern that never matches shows only in front of the owner.
    problems.push(...doubledPatternsOf(module))
    // A step without its sentence fails at the first run, in front of the owner.
    for (const name of new Set([...scripts.matchAll(/\blocal\(\s*(['"`])([\w-]+)\1/g)].map(match => match[2]!))) {
      if (typeof script.read(['locals', name]) !== 'string')
        problems.push(`A script calls \`local("${name}")\`, and the module exports no sentence \`locals.${name}\` that says what the step does.`)
    }
    for (const card of cards) {
      const view = script.explainView(card.data, null, card.name)
      if ('problem' in view) {
        problems.push(`Card "${card.name}": ${view.problem}`)
        continue
      }
      const reading = readCardNode(view.value, 'check')
      const elementProblems = reading.problems.map(problem => `Card "${card.name}": ${problem}`)
      problems.push(...elementProblems)
      options.elements?.push(...elementProblems)
      // An unknown icon draws nothing, so the card would show an empty square in its head.
      for (const icon of reading.node ? iconsOf(reading.node) : []) {
        if (!await hasTablerIcon(icon))
          problems.push(`Card "${card.name}": the icon "${icon}" is not a Tabler icon. Find one with ${SEARCH_ICONS_TOOL_NAME}.`)
      }
      // Each kind of event runs once, so a list of a hundred cells costs one call. A wake that an event sets runs too.
      const seen = new Set<string>()
      // The timers whose stop the check ran, once for each name.
      const stopsChecked = new Set<string>()
      // The scripts whose ends the check ran, once for each name.
      const endsChecked = new Set<string>()
      // A wake runs with the state, the text, and the storage that the event before it kept, as it does in the chat. Its
      // event follows from a timer, and runs at the time that the timer fires.
      const start = options.stored ?? null
      const queue: Array<{ event: CardEvent, state: unknown, stored: unknown, text?: string, action?: true, fromTimer?: number }> = (reading.node ? eventsOf(reading.node) : []).map(event => ({ event, state: null, stored: start }))
      // A code word shows the card and sends this event, so it is a way in also when no element sends it.
      if (script.start()?.card === card.name) {
        const event = { name: 'start', value: { word: '/start', text: '' } }
        const outcome = script.explainOn(event, card.data, null, card.name, start)
        const pressed = 'effects' in outcome ? (['open', 'save', 'send'] as const).filter(effect => outcome.effects?.[effect] !== undefined) : []
        if (pressed.length)
          problems.push(`Card "${card.name}": \`on\` returns \`${pressed.join('` and `')}\` on "start", and a code word presses no button, so nothing happens. Draw a button for it.`)
        queue.push({ event, state: null, stored: start })
      }
      // The actions of the card run with their examples, as the model sends them.
      const listed = script.explainActions(card.data, null, card.name)
      if ('problem' in listed) {
        problems.push(`Card "${card.name}": ${listed.problem}`)
      }
      else {
        proposalOnly.push(...listed.notes.map(note => `Card "${card.name}": ${note}`))
        for (const action of listed.actions) {
          if (action.parameters && !('example' in action))
            problems.push(`Card "${card.name}": the action "${action.name}" has parameters and no example. Give an example of its value, so the check sends it to \`on\`.`)
          // An action without parameters sends no value, so its example never reaches `on`.
          if (!action.parameters && 'example' in action)
            proposalOnly.push(`Card "${card.name}": the action "${action.name}" has an example and no parameters, so you send it without a value, and the example never reaches \`on\`. Give it parameters when it takes a value, or drop the example.`)
          queue.push({ event: actionEvent(action, action.example), state: null, stored: start, action: true })
        }
      }
      // The end of a drag or a pinch runs on the state and the storage that its move left, as the hand sends it.
      const moved = new Map<string, { state: unknown, stored: unknown }>()
      // The events of the elements and the timers that the check ran, and whether it left some unchecked.
      let checked = 0
      let unchecked = false
      for (const { event, state: queued, stored: queuedStored, text, action, fromTimer } of queue) {
        const phase = event.value && typeof event.value === 'object' && 'phase' in event.value ? event.value.phase : undefined
        // An action can share its name with a button and take a value of another shape, so its example runs on its own.
        const key = `${action ? 'action' : fromTimer !== undefined ? 'timer' : 'element'}:${event.name}:${JSON.stringify(phase ?? 'press')}`
        if (seen.has(key))
          continue
        if (!action && checked === MAX_CHECKED_EVENTS) {
          unchecked = true
          continue
        }
        seen.add(key)
        if (!action)
          checked++
        // Only the end of a gesture reads what its move left. An action can name a phase in its own value.
        const gesture = !action && phase === 'end' ? moved.get(event.name) : undefined
        const state = gesture ? gesture.state : queued
        let stored = gesture ? gesture.stored : queuedStored
        const outcome = fromTimer === undefined
          ? script.explainOn(event, card.data, state, card.name, stored)
          : script.atTime(fromTimer, () => script.explainOn(event, card.data, state, card.name, stored))
        if ('problem' in outcome) {
          problems.push(`Card "${card.name}": ${outcome.problem}`)
          continue
        }
        proposalOnly.push(...outcome.notes.map(note => `Card "${card.name}": ${note}`))
        // An action runs when the owner asks the character in words. An action that its own example leaves without an
        // effect is one that `on` does not take, so the character presses it and nothing happens.
        if (action && !outcome.effects) {
          const sent = 'value' in event ? `with its example ${JSON.stringify(event.value)}` : 'without a value'
          proposalOnly.push(`Card "${card.name}": the action "${event.name}" ${sent} returns nothing from \`on\`, so it changes nothing when you send it. Make \`on\` take it, or give the parameters and the example the value that \`on\` reads from \`event.value\`.`)
        }
        const ends = outcome.effects?.end ? outcome.effects : undefined
        const answered = ends ? ANSWERED_EFFECTS.filter(([key]) => key === 'save' ? ends.save?.name : key === 'wake' ? ends.wake && !('stop' in ends.wake) : ends[key]) : []
        if (answered.length)
          proposalOnly.push(`Card "${card.name}": \`on\` returns \`end\` with ${answered.map(([, label]) => label).join(' and ')} on "${event.name}", and an ended card takes no events, so the answer never comes back. Return it without \`end\`, and end the card in the event that brings the answer.`)
        if (outcome.effects?.store)
          stored = outcome.effects.store.value
        if (!action && phase === 'move')
          moved.set(event.name, { state: outcome.effects?.update ? outcome.effects.update.state : state, stored })
        for (const run of outcome.effects?.run ?? []) {
          if ('stop' in run)
            continue
          if (script.typeOf(['runs', run.name]) !== 'function')
            problems.push(`Card "${card.name}": \`on\` starts the script "${run.name}" on "${event.name}", and the module exports no function \`runs.${run.name}\`.`)
          // The check runs no script, because a script makes real calls. A card must still take each end of a script: an
          // error, a stop, and for a script that returns nothing, no value.
          const after = outcome.effects?.update ? outcome.effects.update.state : state
          const done = `${run.name}:done`
          const ends: Array<[CardEvent, string]> = [[{ name: done, value: { refused: true, reason: 'owner' } }, 'after the owner stops the script']]
          if (!/\breturn\b\s*[^\s;}]/.test(script.sourceOf(['runs', run.name])))
            ends.push([{ name: done }, 'of a script that returns nothing, so `value` is undefined'])
          if (!endsChecked.has(run.name)) {
            endsChecked.add(run.name)
            for (const [end, when] of ends) {
              const taken = script.explainOn(end, card.data, after, card.name, stored)
              if ('problem' in taken)
                problems.push(`Card "${card.name}": the event "${done}" fails ${when}: ${taken.problem}`)
            }
          }
          queue.push({ event: { name: `${run.name}:done`, value: { error: 'The check made this error.' } }, state: after, stored, text: outcome.effects?.update?.text ?? text })
        }
        // The runtime counts a timer as repeating by what the card does: a wake with `every`, or a wake that the event of
        // a timer sets. The check uses the same rule.
        const wake = outcome.effects?.wake && !('stop' in outcome.effects.wake) ? outcome.effects.wake : undefined
        const needs: Array<[unknown, string, string]> = [
          [outcome.effects?.ask, 'model', 'asks the character'],
          [outcome.effects?.fetch, 'network', 'fetches from the network'],
          [outcome.effects?.open ?? outcome.effects?.save, 'files', 'opens or saves a file'],
          [wake && (fromTimer !== undefined || wake.every), 'timers', 'sets a repeating timer'],
        ]
        for (const [effect, capability, use] of needs) {
          if (effect && !capabilities.includes(capability))
            (capability === 'timers' ? proposalOnly : problems).push(`Card "${card.name}": \`on\` ${use} on "${event.name}", so the recipe must declare the capability "${capability}" in permissions, with its purpose.`)
        }
        // A timer that comes again shows its words in the question of the card when it is set, and in the list of timers.
        if (wake && fromTimer !== undefined && !wake.every)
          proposalOnly.push(`Card "${card.name}": the event "${event.name}" of a timer sets the timer "${wake.name}", so it comes again. Give that wake \`every\` wherever the card sets it, the words for when it comes, for example \`every: "weekdays at 07:00"\`.`)
        if (wake) {
          const running = outcome.effects?.update ? outcome.effects.update.state : state
          const shown = outcome.effects?.update?.text ?? text
          // A timer counts from the time of the event that sets it, which is the time of a timer that fired, as it does
          // in the runtime.
          const at = wakeTimeOf(wake, fromTimer ?? Date.now())
          queue.push({ event: { name: wake.name, value: wake.value }, state: running, stored, text: shown, fromTimer: at })
          // The owner can stop a timer in the list of timers, and the card gets the event of the timer with
          // `{ stopped: true }`. A card that keeps its state then still shows a timer that is gone.
          if (!stopsChecked.has(wake.name)) {
            stopsChecked.add(wake.name)
            const stop = script.explainOn({ name: wake.name, value: { stopped: true } }, card.data, running, card.name, stored)
            if ('problem' in stop)
              proposalOnly.push(`Card "${card.name}": the stop of the timer "${wake.name}" fails: ${stop.problem}`)
            else if (!stop.effects?.end && !changes(stop.effects?.update && stop.effects.update.state, running) && !changes(stop.effects?.update?.text, shown) && !changes(stop.effects?.store && stop.effects.store.value, stored))
              proposalOnly.push(`Card "${card.name}": the event "${wake.name}" with the value \`{ stopped: true }\` leaves the state, the text, and the storage as they are, so the card still shows the timer after the owner stops it in the list of timers. Read \`event.value\` first, and update the state, the text, or the storage when it holds \`stopped\` or \`refused\`.`)
          }
        }
      }
      // The limit ends chains of events that set each other off. Events that it leaves are no problem of the card, so the
      // note goes back without keeping the recipe from saving.
      if (unchecked)
        (options.notes ?? options.advice ?? []).push(`Card "${card.name}": the check ran ${MAX_CHECKED_EVENTS} events of the elements and the timers and left the rest unchecked. The actions all ran.`)
    }
    return problems
  }, problem => [problem])
}

/** Whether a value is a JSON Schema of an object, as a tool of a chat takes its parameters. */
function isObjectSchema(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const schema = value as { type?: unknown, properties?: unknown, required?: unknown }
  const properties = schema.properties === undefined || (typeof schema.properties === 'object' && schema.properties !== null && !Array.isArray(schema.properties))
  const required = schema.required === undefined || (Array.isArray(schema.required) && schema.required.every(key => typeof key === 'string'))
  return schema.type === 'object' && properties && required
}

/**
 * What keeps the tools of a recipe module from working in a chat. Each tool needs a description, `run` as a function,
 * and parameters that are a JSON Schema of an object, because the chat sends the tools of usable recipes with every
 * request, and a broken tool fails the request. The model reads the problems and fixes the module.
 */
export async function problemsOfRecipeTools(module: string | undefined, mayRun: () => boolean): Promise<string[]> {
  if (!module)
    return []
  return withModule(module, mayRun, (script) => {
    const problems: string[] = []
    // The chat names a tool from the id of its recipe, so a prefix of the longest form stands for every recipe.
    const prefix = recipeToolPrefix('recipe:00000000')
    const named = new Map<string, string>()
    for (const name of script.keys(['tools'])) {
      const toolName = recipeToolName(prefix, name).slice(prefix.length + 1)
      const other = named.get(toolName)
      if (other !== undefined)
        problems.push(`Tools "${other}" and "${name}" both become the tool name "${toolName}". Give them names that differ in letters, digits, or "_", within the first ${TOOL_NAME_MAX - prefix.length - 1} characters.`)
      named.set(toolName, name)
      if (typeof script.read(['tools', name, 'description']) !== 'string')
        problems.push(`Tool "${name}" needs a description: a string that says what it computes.`)
      if (script.typeOf(['tools', name, 'run']) !== 'function')
        problems.push(`Tool "${name}" needs \`run(input)\`, a function that returns JSON.`)
      const parameters = script.read(['tools', name, 'parameters'])
      if (parameters !== undefined && !isObjectSchema(parameters))
        problems.push(`Tool "${name}": \`parameters\` must be a JSON Schema of an object, for example { type: 'object', properties: { row: { type: 'integer' } }, required: ['row'] }.`)
    }
    return problems
  }, problem => [problem])
}

/**
 * The storage that a module declares, for the approval of a change: a change that raises the version of the storage
 * without `storage.migrate` leaves the stored value unread. `undefined` for a module without a storage or one that does
 * not load.
 */
export async function storageOf(module: string | undefined, mayRun: () => boolean): Promise<CardStorageDeclaration | undefined> {
  if (!module)
    return undefined
  return withModule<CardStorageDeclaration | undefined>(module, mayRun, script => script.storage(), () => undefined)
}

/** What each step of this device does, by name, as `locals` of a module says. Empty for a module that does not load. */
export async function localsOf(module: string | undefined, mayRun: () => boolean): Promise<Record<string, string>> {
  if (!module)
    return {}
  return withModule<Record<string, string>>(module, mayRun, (script) => {
    const locals = script.read(['locals']) as Record<string, unknown> | null | undefined
    return Object.fromEntries(Object.entries(locals ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  }, () => ({}))
}

/** Each way to write a text as one string literal of JavaScript. */
function literalsOf(text: string) {
  return ['\'', '"', '`'].map(quote => `${quote}${text.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`).replaceAll('\n', '\\n')}${quote}`)
}

/** Each place of a code that holds a text as one string literal. */
function placesOf(code: string, text: string) {
  return literalsOf(text).flatMap(literal => code.split(literal).slice(0, -1).map((_, index, parts) => {
    const start = parts.slice(0, index + 1).join(literal).length
    return { start, end: start + literal.length }
  }))
}

/**
 * The module with new sentences in `locals`, by the name of the step. The character writes each sentence as one string
 * literal. A sentence that it wrote in another way keeps its text.
 *
 * @example
 * await moduleWithLocals(`export const locals = { play: 'Plays it.' }`, { play: 'Plays the file until it ends.' }, () => true)
 * // => `export const locals = { play: "Plays the file until it ends." }`
 */
export async function moduleWithLocals(module: string, sentences: Readonly<Record<string, string>>, mayRun: () => boolean): Promise<string> {
  let next = module
  let locals = await localsOf(module, mayRun)
  for (const [name, sentence] of Object.entries(sentences)) {
    const old = locals[name]
    if (old === undefined || old === sentence)
      continue
    const wanted = { ...locals, [name]: sentence }
    // The same text can also stand outside `locals`, so a place counts only when `locals` then reads as it must.
    for (const tried of placesOf(next, old).map(({ start, end }) => `${next.slice(0, start)}${JSON.stringify(sentence)}${next.slice(end)}`)) {
      if (isEqual(await localsOf(tried, mayRun), wanted)) {
        next = tried
        locals = wanted
        break
      }
    }
  }
  return next
}

/**
 * What the cards of a module get from a stored value:
 * - `read`: the value, as it is or converted.
 * - `undeclared`: nothing, because the module declares no storage or does not load.
 * - `unconverted`: nothing, because the module cannot convert the value of another version.
 */
export type StorageReading = 'read' | 'undeclared' | 'unconverted'

/** Tries `module` on a copy of the stored value. Nothing is stored. */
export async function storageReadingOf(module: string | undefined, record: StoredRecipeValue, mayRun: () => boolean): Promise<StorageReading> {
  if (!module)
    return 'undeclared'
  return withModule<StorageReading>(module, mayRun, (script) => {
    if (!script.storage())
      return 'undeclared'
    return readStored(script, record) ? 'read' : 'unconverted'
  }, () => 'undeclared')
}

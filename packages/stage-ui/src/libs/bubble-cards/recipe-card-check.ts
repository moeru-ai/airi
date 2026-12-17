import type { CardNode } from './card-node'
import type { CardEvent, CardScript, CardStorageDeclaration } from './script'

import { errorMessageFrom } from '@moeru/std'

import { SEARCH_ICONS_TOOL_NAME } from '../../tools/search-icons'
import { hasTablerIcon } from '../tabler-icons'
import { readCardNode } from './card-node'

/** A card whose events wake each other runs at most this many different events in a check. */
const MAX_CHECKED_EVENTS = 64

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

/** Loads a module for a check, runs `use` on it, and frees it. A module that does not load gives what `failed` makes. */
async function withModule<T>(module: string, use: (script: CardScript) => T | Promise<T>, failed: (message: string) => T): Promise<T> {
  let script: CardScript
  try {
    const { CardScript } = await import('./script')
    script = await CardScript.load(module, 'recipe-check.js')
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

/** A card of a recipe, with the data of the part to check it on. */
export interface RecipeCardCheck {
  name: string
  data: unknown
}

/**
 * What keeps the cards of a recipe from drawing parts with the given data. The module must load, the `view` of each card
 * script must return elements that the host draws in full, and `on` must take every event that the elements and the
 * actions of the card name. An effect that uses a capability needs the capability in `capabilities`. The model reads
 * the problems and fixes the cards or the data.
 *
 * A part has no state when a tool makes it, so each check reads `state` as `null`.
 */
export async function problemsOfRecipeCards(module: string | undefined, cards: readonly RecipeCardCheck[], capabilities: readonly string[] = []): Promise<string[]> {
  if (cards.length === 0)
    return []
  if (!module)
    return cards.map(card => `The card "${card.name}" needs a module that exports \`cards.${card.name}\`.`)
  return withModule(module, async (script) => {
    const problems: string[] = []
    for (const card of cards) {
      const view = script.explainView(card.data, null, card.name)
      if ('problem' in view) {
        problems.push(`Card "${card.name}": ${view.problem}`)
        continue
      }
      const reading = readCardNode(view.value, 'check')
      problems.push(...reading.problems.map(problem => `Card "${card.name}": ${problem}`))
      // An unknown icon draws nothing, so the card would show an empty square in its head.
      for (const icon of reading.node ? iconsOf(reading.node) : []) {
        if (!await hasTablerIcon(icon))
          problems.push(`Card "${card.name}": the icon "${icon}" is not a Tabler icon. Find one with ${SEARCH_ICONS_TOOL_NAME}.`)
      }
      // Each kind of event runs once, so a list of a hundred cells costs one call. A wake that an event sets runs too.
      const seen = new Set<string>()
      // A wake runs with the state that the event before it kept, as it does in the chat.
      const queue: Array<{ event: CardEvent, state: unknown, action?: true }> = (reading.node ? eventsOf(reading.node) : []).map(event => ({ event, state: null }))
      // The actions of the card run with their examples, as the model sends them.
      const listed = script.explainActions(card.data, null, card.name)
      if ('problem' in listed) {
        problems.push(`Card "${card.name}": ${listed.problem}`)
      }
      else {
        problems.push(...listed.notes.map(note => `Card "${card.name}": ${note}`))
        for (const action of listed.actions) {
          if (action.parameters && !('example' in action))
            problems.push(`Card "${card.name}": the action "${action.name}" has parameters and no example. Give an example of its value, so the check sends it to \`on\`.`)
          queue.push({ event: { name: action.name, ...('example' in action ? { value: action.example } : {}) }, state: null, action: true })
        }
      }
      // The end of a drag or a pinch runs on the state that its move drew, as the hand sends it.
      const moved = new Map<string, unknown>()
      // The storage of the recipe starts empty, and each event reads what the events before it kept.
      let stored: unknown = null
      for (const { event, state: queued, action } of queue) {
        const phase = event.value && typeof event.value === 'object' && 'phase' in event.value ? event.value.phase : undefined
        // An action can share its name with a button and take a value of another shape, so its example runs on its own.
        const key = `${action ? 'action' : 'element'}:${event.name}:${JSON.stringify(phase ?? 'press')}`
        if (seen.has(key))
          continue
        if (seen.size === MAX_CHECKED_EVENTS)
          break
        seen.add(key)
        const state = phase === 'end' && moved.has(event.name) ? moved.get(event.name) : queued
        const outcome = script.explainOn(event, card.data, state, card.name, stored)
        if ('problem' in outcome) {
          problems.push(`Card "${card.name}": ${outcome.problem}`)
          continue
        }
        problems.push(...outcome.notes.map(note => `Card "${card.name}": ${note}`))
        if (outcome.effects?.store)
          stored = outcome.effects.store.value
        if (phase === 'move')
          moved.set(event.name, outcome.effects?.update ? outcome.effects.update.state : state)
        const needs: Array<[unknown, string, string]> = [
          [outcome.effects?.ask, 'model', 'asks the character'],
          [outcome.effects?.fetch, 'network', 'fetches from the network'],
          [outcome.effects?.open ?? outcome.effects?.save, 'files', 'opens or saves a file'],
          [outcome.effects?.wake && 'repeat' in outcome.effects.wake && outcome.effects.wake.repeat, 'timers', 'sets a repeating timer'],
        ]
        for (const [effect, capability, use] of needs) {
          if (effect && !capabilities.includes(capability))
            problems.push(`Card "${card.name}": \`on\` ${use} on "${event.name}", so the recipe must declare the capability "${capability}" in permissions, with its purpose.`)
        }
        const wake = outcome.effects?.wake
        if (wake && !('stop' in wake))
          queue.push({ event: { name: wake.name, value: wake.value }, state: outcome.effects?.update ? outcome.effects.update.state : state })
      }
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
export async function problemsOfRecipeTools(module: string | undefined): Promise<string[]> {
  if (!module)
    return []
  return withModule(module, (script) => {
    const problems: string[] = []
    for (const name of script.keys(['tools'])) {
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
export async function storageOf(module: string | undefined): Promise<CardStorageDeclaration | undefined> {
  if (!module)
    return undefined
  return withModule<CardStorageDeclaration | undefined>(module, script => script.storage(), () => undefined)
}

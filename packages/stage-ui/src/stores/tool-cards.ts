import type { ToolCard } from '@proj-airi/agents/tool-card'
import type {} from 'pinia-plugin-synced'

import type { ReplyCardFrequency } from '../tools/draw-card'
import type { McpCallToolResult } from '../tools/mcp'

import { errorMessageFrom } from '@moeru/std'
import { extractToolResult } from '@openuidev/lang-core'
import { createToolCardAgent } from '@proj-airi/agents/tool-card'
import { defineProfileSetting, readCachedToolCards, useProfileSetting, writeCachedToolCards } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, toRaw } from 'vue'

import * as v from 'valibot'

import { useTextGeneration } from '../composables/text-generation'
import { toolCardDataRepo } from '../database/repos/tool-card-data.repo'
import { evaluateCard, problemsOfProgram } from '../libs/cards/program'
import { cardLanguagePrompt } from '../libs/cards/prompt'
import { MCP_CALL_TOOL_NAME } from '../tools/mcp'
import { createSearchIconsTool } from '../tools/search-icons'
import { useLlmToolsStore } from './ai/chat-llm/tools'
import { useCharacterRuntimeConfig } from './character/runtime-config'

// The settings that this module reads and writes.
defineProfileSetting('tool-cards', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('tool-cards', 'reply-cards', { syncGroup: 'preferences' })
defineProfileSetting('tool-cards', 'reply-card-frequency', { syncGroup: 'preferences' })
defineProfileSetting('tool-cards', 'ask-questions', { syncGroup: 'preferences' })

/**
 * The top-level shape of a result: the sorted field names of an object, or the kind of any other value. Each shape of a
 * tool gets its own card, so a card meets only the results that it was made for.
 */
export type ToolCardShape
  = | { kind: 'object', fields: string[] }
    | { kind: 'array' | 'string' | 'number' | 'boolean' }

/** The shape of a result that a card reads. The result is never empty. */
export function toolCardShapeOf(data: unknown): ToolCardShape {
  if (Array.isArray(data))
    return { kind: 'array' }
  if (data !== null && typeof data === 'object')
    return { kind: 'object', fields: Object.keys(data).sort() }
  if (typeof data === 'number')
    return { kind: 'number' }
  if (typeof data === 'boolean')
    return { kind: 'boolean' }
  return { kind: 'string' }
}

/**
 * A card that a model made for the results of a tool. The result of the latest call that it draws lives apart, in
 * {@link toolCardDataRepo}, because it can be large.
 */
export interface SavedToolCard extends Omit<ToolCard, 'name'> {
  /** The tool and the shape of the results that the card shows. */
  key: string
  /** The tool that the card shows: the registered name, or `server::tool` for an MCP tool. A card without it has its tool as its key. */
  tool?: string
  /** A card without it is keyed by its tool and shows every result of the tool that no card of a shape shows. */
  shape?: ToolCardShape
  name?: string
  createdAt: number
  /** When the tool last returned a result of this shape that the card draws. The latest call changes with it. */
  usedAt: number
}

/** A card from before the cards of a shape has no `tool`. Its key is its tool. */
export function toolOfCard(card: SavedToolCard) {
  return card.tool ?? card.key
}

const savedToolCardSchema = v.object({
  key: v.string(),
  tool: v.optional(v.string()),
  shape: v.optional(v.union([
    v.object({ kind: v.literal('object'), fields: v.array(v.string()) }),
    v.object({ kind: v.picklist(['array', 'string', 'number', 'boolean']) }),
  ])),
  name: v.optional(v.string()),
  description: v.string(),
  program: v.string(),
  createdAt: v.number(),
  usedAt: v.number(),
})

/** A call that the chat shows with a card, as the chat asks for its card. */
export interface ToolCardCall {
  /**
   * The call in the chat: its message and its key in the reply. Each call gets at most one new card on its own after
   * its card failed to draw.
   */
  callId: string
  /** `<tool>#<shape>`. The field names of an object go in as JSON, so a name with a comma stays apart. */
  key: string
  /** The tool that the card shows: the registered name, or `server::tool` for an MCP tool. */
  tool: string
  shape: ToolCardShape
  toolName: string
  args: string
  /** What the call does and why, as the chat model wrote it in the call. */
  summary?: string
  /** The result of the call as data. */
  data: unknown
  /** The locale of the chat. The labels of the card use its language. */
  locale: string
  /** Conversation that produced the call so card generation uses that conversation's character model. */
  sessionId?: string
}

/** One call that needs a card. Every field crosses windows, so every field is plain data. */
export interface ToolCardRequest {
  key: string
  /** The tool that the card shows: the registered name, or `server::tool` for an MCP tool. */
  tool: string
  shape: ToolCardShape
  /** The name of the called tool. For an MCP tool it is the proxy tool, and `tool` names the MCP tool. */
  toolName: string
  args: string
  /** What the call does and why, as the chat model wrote it in the call. */
  summary?: string
  /** The result of the call. */
  data: unknown
  /** The language of the labels, as a name that the model reads. */
  language: string
  /** Makes a new card when the shape of the tool already has one. The new card replaces it. */
  replace?: boolean
  /** Conversation that produced the call, when triggered from a chat view. */
  sessionId?: string
}

/** The stored cards. A stored card that does not match the schema is dropped, and the next call of its tool makes one again. */
function readStoredCards(): SavedToolCard[] {
  try {
    const stored = readCachedToolCards<unknown>()
    return stored.flatMap((entry) => {
      const parsed = v.safeParse(savedToolCardSchema, entry)
      return parsed.success ? [parsed.output] : []
    })
  }
  catch {
    return []
  }
}

/** The value of a JSON string, or the text itself when it holds no JSON. */
function valueOfText(text: string): unknown {
  try {
    return JSON.parse(text)
  }
  catch {
    return text
  }
}

/** The language of the labels, as a name that the model reads, in the language itself. */
function languageNameOf(locale: string) {
  return new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale
}

/** Unwraps the result of an MCP call. An error result has nothing to show, so it reads as undefined. */
function mcpResultOf(result: unknown) {
  if (result === null || typeof result !== 'object')
    return result
  const { content, structuredContent, isError } = result as McpCallToolResult
  if (!Array.isArray(content) && structuredContent === undefined)
    return result
  try {
    return extractToolResult({ content: (content ?? []) as { type: string }[], structuredContent, isError })
  }
  catch {
    return undefined
  }
}

/**
 * Reads what a card of a call shows. The data is the raw value, not the reactive copy of the chat, so a request with it
 * can cross windows. `undefined` means that the call has nothing to show, for example an empty result or an MCP error.
 */
export function readToolCardCall(toolName: string, args: string, result: unknown): { key: string, tool: string, shape: ToolCardShape, data: unknown } | undefined {
  let tool = toolName
  // The chat keeps most results as a JSON string, so the string is read first. An MCP result unwraps after that. A result
  // that the chat keeps as an object is reactive there, and a window cannot send a reactive value to the leader.
  let value = typeof result === 'string' ? valueOfText(result) : toRaw(result)
  if (toolName === MCP_CALL_TOOL_NAME) {
    let name: unknown
    try {
      name = (JSON.parse(args) as { name?: unknown }).name
    }
    catch {
      return undefined
    }
    if (typeof name !== 'string' || !name)
      return undefined
    tool = name
    value = mcpResultOf(value)
  }
  if (value === undefined || value === null || value === '')
    return undefined
  const shape = toolCardShapeOf(value)
  return { key: `${tool}#${shape.kind === 'object' ? JSON.stringify(shape.fields) : shape.kind}`, tool, shape, data: value }
}

/**
 * The saved cards, shared by every window.
 *
 * The leader owns the side effects: it asks the chat model for each card once, even when several windows ask for it,
 * and writes the cards to localStorage. Other windows read the stored cards once, then receive each change as a state snapshot.
 */
const useToolCardsStateStore = defineStore('tool-cards-state', () => {
  const cards = ref<SavedToolCard[]>(readStoredCards())
  // Which tools get a card now, and which failed. Every window shows them on the calls of those tools, so they are
  // shared state, and only the leader changes them.
  const making = ref<string[]>([])
  const failed = ref<string[]>([])

  const runtimeConfig = useCharacterRuntimeConfig()
  const llmTools = useLlmToolsStore()
  const { generateText } = useTextGeneration()

  // Leader-local bookkeeping. One request per key runs at a time. A delete starts a new generation of its key, so a
  // request that started before the delete does not write its card back.
  const running = new Map<string, Promise<boolean>>()
  const generations = new Map<string, number>()

  async function make(request: ToolCardRequest): Promise<ToolCard> {
    const selection = (request.sessionId ? runtimeConfig.resolveForSession(request.sessionId)?.consciousness : undefined)
      ?? runtimeConfig.resolveAccountDefaults().consciousness
    const providerId = selection.provider
    const model = selection.model
    if (!providerId || !model)
      throw new Error('No chat model is configured')
    const tool = llmTools.tools.find(entry => entry.function.name === request.toolName)
    // An MCP tool runs through the proxy tool, whose description is about the proxy, so an MCP card has none.
    const description = request.tool === request.toolName ? tool?.function.description : undefined
    const agent = createToolCardAgent({
      generateText: generateText({ providerId, model }),
      validate: program => problemsOfProgram(program, { key: request.tool, data: request.data }),
      // The model searches the icons that it names, so a card never guesses one.
      tools: await createSearchIconsTool(),
    })
    return agent.make({
      catalogPrompt: ['You write a card in openui-lang, a declarative UI language, as the program of an app card.', '', cardLanguagePrompt('tool')].join('\n'),
      key: request.tool,
      description,
      args: request.args,
      summary: request.summary,
      result: request.data,
      language: request.language,
    }, new AbortController().signal)
  }

  /** Removes the latest call of a card version that no card uses. One left behind has no card to show it. */
  async function forgetLatestCall(key: string, version: number) {
    await toolCardDataRepo.remove(key, version)
      .catch(error => console.warn('[tool-cards] Failed to remove the latest call of a card:', errorMessageFrom(error)))
  }

  /** Saves the cards into `profile-<id>.tool_cards`, then shows them. */
  function commit(next: SavedToolCard[]) {
    writeCachedToolCards(next)
    cards.value = next
  }

  /**
   * Makes the card of one shape of a tool. Resolves to whether the shape has a card afterwards.
   * A request for a key that has a card resolves at once, unless it asks to replace the card. A key that failed is not
   * tried again on its own, so a broken tool never repeats requests: only a request to replace the card retries it.
   */
  async function makeCard(request: ToolCardRequest): Promise<boolean> {
    const { key } = request
    if (!request.replace && cards.value.some(card => card.key === key))
      return true
    const current = running.get(key)
    if (current)
      return current
    if (!request.replace && failed.value.includes(key))
      return false

    const generation = generations.get(key) ?? 0
    const run = (async () => {
      making.value = [...making.value, key]
      failed.value = failed.value.filter(entry => entry !== key)
      try {
        const made = await make(request)
        const now = Date.now()
        const card: SavedToolCard = { key, tool: request.tool, shape: request.shape, ...made, createdAt: now, usedAt: now }
        // The card and its latest call are one save. The latest call goes first, under the version of the new card, so
        // a card never shows without its preview. A failed save fails the card, and the card that was there keeps its
        // own preview.
        await toolCardDataRepo.set(key, card.createdAt, request.data)
        const previous = cards.value.find(entry => entry.key === key)
        try {
          if ((generations.get(key) ?? 0) !== generation) {
            await forgetLatestCall(key, card.createdAt)
            return false
          }
          commit([...cards.value.filter(entry => entry.key !== key), card])
        }
        catch (error) {
          await forgetLatestCall(key, card.createdAt)
          throw error
        }
        if (previous)
          await forgetLatestCall(key, previous.createdAt)
        return true
      }
      catch (error) {
        console.warn('[tool-cards] Failed to make a card:', errorMessageFrom(error))
        if ((generations.get(key) ?? 0) === generation)
          failed.value = [...failed.value, key]
        return false
      }
      finally {
        running.delete(key)
        making.value = making.value.filter(entry => entry !== key)
      }
    })()
    running.set(key, run)
    return run
  }

  /** Deletes a card. A card that the model still makes for its key is dropped when it arrives. */
  async function deleteCard(key: string) {
    generations.set(key, (generations.get(key) ?? 0) + 1)
    failed.value = failed.value.filter(entry => entry !== key)
    const card = cards.value.find(entry => entry.key === key)
    commit(cards.value.filter(entry => entry.key !== key))
    if (card)
      await forgetLatestCall(key, card.createdAt)
  }

  /**
   * Ends the card requests that no request in this window runs. A promoted leader calls it: the requests of the old
   * leader died with it, and their keys would show a card on its way forever. They count as failed, so the chat offers
   * to try again.
   */
  function releaseOrphanedCards() {
    const orphaned = making.value.filter(key => !running.has(key))
    if (orphaned.length === 0)
      return
    making.value = making.value.filter(key => running.has(key))
    failed.value = [...new Set([...failed.value, ...orphaned])]
  }

  /**
   * Keeps the latest call that a card draws, for the version of the card. A key without a card keeps nothing. A call
   * that the card cannot draw keeps the call before it: the key holds only the top-level fields, so a result can still
   * miss a nested value that the card reads. The new `usedAt` comes after the call is in place, so a preview that reads
   * again on it finds the new call. A call that fails to save keeps the call before it.
   */
  async function recordCall(key: string, data: unknown) {
    const card = cards.value.find(entry => entry.key === key)
    if (!card || evaluateCard(card.program, data).problems.length > 0)
      return
    await toolCardDataRepo.set(key, card.createdAt, data)
    const now = Date.now()
    commit(cards.value.map(card => card.key === key ? { ...card, usedAt: now } : card))
  }

  return { cards, making, failed, makeCard, deleteCard, recordCall, releaseOrphanedCards }
}, {
  synced: {
    actions: ['makeCard', 'deleteCard', 'recordCall'],
    state: true,
  },
})

/** How the chat shows the card of one call. */
export type ToolCardView
  = | { status: 'none' }
    /** The leader makes a card for the tool. `card` is the card that the new one replaces. */
    | { status: 'making', card?: SavedToolCard }
    | { status: 'shown', card: SavedToolCard }
    /** The shape of the result has no card that draws it, and the last try failed. The owner can try again. */
    | { status: 'failed' }

/**
 * The cards of tool calls, as this window shows them.
 *
 * The chat reports what it shows and which card failed to draw. This store decides when a card is made: a new call
 * asks at once, so its card is ready when the owner unfolds it, and an old call asks only when its row is unfolded.
 */
export const useToolCardsStore = defineStore('tool-cards', () => {
  const state = useToolCardsStateStore()
  // Off, the chat makes no cards and shows every call as it is. The saved cards stay for when it is on again.
  const enabled = useProfileSetting<boolean>('tool-cards.enabled', true)
  // Off, the chat model gets no card tool in the owner's chat, so it answers in text. Cards in old replies still show.
  const replyCardsEnabled = useProfileSetting<boolean>('tool-cards.reply-cards', true)
  // How readily the chat model draws a card while reply cards are on. It changes when the prompt tells the model to draw one.
  const replyCardFrequency = useProfileSetting<ReplyCardFrequency>('tool-cards.reply-card-frequency', 'medium')
  // Off, the chat model gets no tool that asks the owner with answers to pick, so it asks in text. It does not follow
  // the cards: a question is not a card.
  const askQuestionsEnabled = useProfileSetting<boolean>('tool-cards.ask-questions', true)

  const cardsByKey = computed(() => new Map(state.cards.map(card => [card.key, card])))
  /** The saved cards, newest first. */
  const cards = computed(() => [...state.cards].sort((left, right) => right.createdAt - left.createdAt))
  const making = computed(() => new Set(state.making))
  const failed = computed(() => new Set(state.failed))
  // The program that failed to draw the result of each call. The program of a new card draws again.
  const brokenCalls = shallowRef<ReadonlyMap<string, string>>(new Map())

  function requestOf(call: ToolCardCall, replace?: boolean): ToolCardRequest {
    return { key: call.key, tool: call.tool, shape: call.shape, toolName: call.toolName, args: call.args, summary: call.summary, data: call.data, language: languageNameOf(call.locale), replace, ...(call.sessionId ? { sessionId: call.sessionId } : {}) }
  }

  function ask(call: ToolCardCall, replace?: boolean) {
    state.makeCard(requestOf(call, replace))
      .catch(error => console.warn('[tool-cards] Failed to ask for a card:', errorMessageFrom(error)))
  }

  /** A card without a shape is keyed by its tool, so it draws the calls of the tool that no card of a shape draws. */
  function cardOf(call: { key: string, tool: string }) {
    return cardsByKey.value.get(call.key) ?? cardsByKey.value.get(call.tool)
  }

  function viewOf(call: ToolCardCall): ToolCardView {
    if (!enabled.value)
      return { status: 'none' }
    const card = cardOf(call)
    if (making.value.has(call.key))
      return { status: 'making', card }
    if (card)
      return brokenCalls.value.get(call.callId) === card.program ? { status: 'failed' } : { status: 'shown', card }
    return failed.value.has(call.key) ? { status: 'failed' } : { status: 'none' }
  }

  /**
   * Reports a call that the chat shows. `fresh` says that the call finished while its reply streams, and `open` that
   * its row is unfolded. A shape without a card gets one from such a call. A shape that failed waits for a try again.
   */
  function want(call: ToolCardCall, shown: { fresh: boolean, open: boolean }) {
    if (enabled.value && (shown.fresh || shown.open) && viewOf(call).status === 'none')
      ask(call)
  }

  /** Reports a card that failed to draw the result of a call. The first failure of each call asks for a new card. */
  function reportBroken(call: ToolCardCall, program: string) {
    if (brokenCalls.value.get(call.callId) === program)
      return
    const first = !brokenCalls.value.has(call.callId)
    brokenCalls.value = new Map(brokenCalls.value).set(call.callId, program)
    if (first && enabled.value)
      ask(call, true)
  }

  /** Asks for a new card of a call: the owner wants another card, or tries again after a failure. */
  function remake(call: ToolCardCall) {
    if (enabled.value)
      ask(call, true)
  }

  async function remove(key: string) {
    await state.deleteCard(key)
  }

  /** Keeps a finished call of a saved reply as the latest call on the card of its shape. A shape without a card keeps nothing. */
  async function recordCall(toolName: string, args: string, result: unknown) {
    const call = readToolCardCall(toolName, args, result)
    const card = call && cardOf(call)
    if (call && card)
      await state.recordCall(card.key, call.data)
  }

  /** Ends the card requests of an old leader. Only a promoted leader calls it. */
  function releaseOrphanedCards() {
    state.releaseOrphanedCards()
  }

  /** The result of the latest call that a card draws, for its preview. A card can have none. */
  async function latestCallOf(card: SavedToolCard) {
    return toolCardDataRepo.get(card.key, card.createdAt)
  }

  return { enabled, replyCardsEnabled, replyCardFrequency, askQuestionsEnabled, cards, viewOf, want, reportBroken, remake, remove, recordCall, releaseOrphanedCards, latestCallOf }
})

import type { Conversation } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { ExecutableTool } from '@xsai/text'
import type { SyncedPiniaRuntime } from 'pinia-plugin-synced'

import type { LlmStreamOptions } from './ai/chat-llm/llm'

import en from '@proj-airi/i18n/locales/en'

import { seedCachedCharacters, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { chat as createChatModel } from '@xsai/text-chat'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h, toRaw } from 'vue'
import { createI18n } from 'vue-i18n'

import { recipesRepo } from '../database/repos/recipes.repo'
import { CONVERSATION_COMPACT_FLAG } from '../libs/feature-flags'
import { MCP_AGENT_EXECUTION_PROMPT } from '../tools/mcp'
import { USE_RECIPE_TOOL_NAME } from '../tools/use-recipe'
import { useLLM } from './ai/chat-llm/llm'
import { useLlmToolsStore } from './ai/chat-llm/tools'
import { useLlmToolsetPromptsStore } from './ai/chat-llm/toolset-prompts'
import { useChatStore } from './chat'
import { useChatSessionStore } from './chat/session-store'
import { useFeatureFlagsStore } from './feature-flags'
import { useModsServerChannelStore } from './mods/api/channel-server'
import { useConsciousnessStore } from './modules/consciousness'
import { useRecipesStore } from './recipes'

const pinias: ReturnType<typeof createPinia>[] = []

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', model: createChatModel({ model, baseURL: 'https://example.com/' }), config: { model, baseURL: 'https://example.com/' } }),
}

/**
 * Mounts the chat with real stores. Only the model boundary is replaced: provider resolution and the stream.
 * `reply` answers each request from its prompt, and the returned prompts list every request in order.
 */
async function setupChat(reply: (prompt: string, options?: LlmStreamOptions) => Promise<string>, contextWindow = -1) {
  // A send reads the provider and model of the session character. The card store reads them from storage when it starts.
  const modules = {
    consciousness: { provider: 'openai', model: 'test-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  seedCachedCharacters([['default', { name: 'Character', version: '1.0', extensions: { airi: { agents: {}, modules, contextWindow } } }]])
  seedProfileSetting('card.legacy-module-defaults', modules)
  const pinia = createPinia()
  pinias.push(pinia)
  render(defineComponent({
    setup() {
      useChatStore()
      return () => h('div')
    },
  }), { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] } })
  const sessions = useChatSessionStore(pinia)
  await sessions.initialize()
  // Sessions persist in IndexedDB across tests, so each test talks in a conversation of its own.
  await sessions.createSession(sessions.sessionMetas[sessions.activeSessionId]?.characterId ?? 'default')
  const consciousness = useConsciousnessStore(pinia)
  consciousness.activeProvider = 'openai'
  consciousness.activeModel = 'test-model'
  vi.spyOn(consciousness, 'getChatProviderInstance').mockResolvedValue(provider)
  const prompts: string[] = []
  const stream = useLLM(pinia).stream
  vi.spyOn(useLLM(pinia), 'stream').mockImplementation(async (_model, _provider, context, options) => {
    const prompt = JSON.stringify(context)
    prompts.push(prompt)
    const text = await reply(prompt, options)
    if (text)
      await options?.onStreamEvent?.({ type: 'text-delta', text })
    await options?.onStreamEvent?.({ type: 'finish' })
  })
  return { pinia, chat: useChatStore(pinia), sessions, recipes: useRecipesStore(pinia), prompts, stream }
}

/**
 * Waits until the conversation holds `count` notices and no turn runs.
 * A finished task sends its notice in the background, so a test that ends sooner leaves the send running into the next test.
 */
async function waitForNotices(chat: ReturnType<typeof useChatStore>, sessions: ReturnType<typeof useChatSessionStore>, sessionId: string, count: number) {
  const notices = () => sessions.getSessionMessages(sessionId).filter(message => message.role === 'user' && message.notice).length
  await expect.poll(() => [notices(), chat.activeTurns.length]).toEqual([count, 0])
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const pinia of pinias.splice(0)) {
    useModsServerChannelStore(pinia).dispose()
    useChatStore(pinia).dispose()
    disposePinia(pinia)
  }
  localStorage.clear()
  await recipesRepo.clear()
})

it.each(['off', 'cleanup', 'delete', 'leadership'] as const)('invalidates the correct summary on %s without aborting an unrelated request', async (change) => {
  const started = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()]
  const prepared = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const summaryGate = Promise.withResolvers<void>()
  const mainGate = Promise.withResolvers<void>()
  const mainSignals: AbortSignal[] = []
  let summaries = 0
  const source: Conversation = { turns: [{ type: 'assistant', id: 'fixture-run', status: 'completed', rounds: [0, 1, 2, 3].map(index => ({
    id: `fixture-round-${index}`,
    content: [{ type: 'text', text: 'F'.repeat(100000) }],
    toolInvocations: [],
    projectionIssues: [],
  })) }] }
  const { pinia, chat, sessions } = await setupChat(async (_prompt, options) => {
    const signal = options?.abortSignal
    if (!signal)
      throw new Error('Missing fixture signal')
    if (options?.taskTools) {
      started[summaries++]!.resolve(signal)
      await summaryGate.promise
      return 'Stale fixture summary'
    }
    const index = mainSignals.push(signal) - 1
    await options?.prepareConversation?.(source, {
      scope: 'fixture-model',
      model: 'test-model',
      request: provider.generation('test-model'),
      measureContextBytes: context => new TextEncoder().encode(JSON.stringify(context)).byteLength,
    })
    prepared[index]!.resolve()
    await mainGate.promise
    return 'Fixture finished'
  })
  const flags = useFeatureFlagsStore(pinia)
  flags.setVariant(CONVERSATION_COMPACT_FLAG.key, 'background')
  flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
  let leadershipChanged: ((leader: boolean) => void) | undefined
  if (change === 'leadership') {
    const leadership: SyncedPiniaRuntime = {
      addRole: () => () => {},
      dispose: () => {},
      getLeaderId: () => undefined,
      getParticipantCount: () => 1,
      getParticipants: () => [],
      getRoles: () => [],
      isLeader: () => false,
      onCoordinationChange: () => () => {},
      onLeadershipChange: (listener) => {
        leadershipChanged = listener
        return () => {}
      },
      participantId: 'fixture',
      plugin: () => {},
    }
    await chat.initialize(leadership)
  }
  const a = sessions.activeSessionId
  const sendA = chat.send({ sessionId: a, text: 'Controlled lifecycle A' })
  let sendB: ReturnType<typeof chat.send> | undefined
  let cleanup: Promise<void> | undefined
  try {
    // Queue the older snapshot first. Both foregrounds must settle before either summary can dispatch.
    await prepared[0]!.promise
    const b = await sessions.createSession(sessions.sessionMetas[a]!.characterId)
    sendB = chat.send({ sessionId: b, text: 'Controlled lifecycle B' })
    await prepared[1]!.promise
    expect(summaries).toBe(0)
    mainGate.resolve()
    await Promise.all([sendA, sendB])
    await expect.poll(() => summaries).toBe(1)
    const signalA = await started[0]!.promise

    if (change === 'off')
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, false)
    if (change === 'cleanup')
      cleanup = chat.cleanup(a)
    if (change === 'delete')
      cleanup = chat.deleteSession(a)
    if (change === 'leadership')
      leadershipChanged?.(false)
    expect(signalA.aborted).toBe(true)
    expect(mainSignals.every(signal => !signal.aborted)).toBe(true)

    summaryGate.resolve()
    if (change === 'cleanup' || change === 'delete') {
      await expect.poll(() => summaries).toBe(2)
      expect((await started[1]!.promise).aborted).toBe(false)
    }
    else {
      // Wait past the scheduler's quiet window: the second snapshot must have been discarded globally.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaries).toBe(1)
    }
  }
  finally {
    mainGate.resolve()
    summaryGate.resolve()
    await Promise.allSettled([sendA, sendB, cleanup])
  }
})

it.each([
  { original: ['computer_use', 'computer_use_read_image'], selected: ['computer_use', 'unrelated_tool'], expected: ['computer_use'], sourceTurn: 'owner-turn' },
  { original: ['computer_use'], selected: [], expected: [], sourceTurn: 'owner-turn' },
  { original: [], selected: ['computer_use'], expected: [], sourceTurn: 'owner-turn' },
  { original: ['computer_use'], selected: ['computer_use'], expected: [], sourceTurn: 'missing-turn' },
])('bounds notice tools by the source turn and current selection: %j', async ({ original, selected, expected, sourceTurn }) => {
  const { pinia, chat, sessions, stream } = await setupChat(async () => '')
  const execute = vi.fn(async () => 'No native executor in this fixture.')
  const names = ['computer_use', 'computer_use_read_image', 'unrelated_tool']
  useLlmToolsStore(pinia).addTools(...names.map(name => ({
    id: `fixture:${name}`,
    name,
    description: 'Controlled read-only fixture.',
    inputSchema: { schema: { type: 'object' as const, properties: {} } },
    requiresExplicitSelection: true,
    execute,
  })))
  const requests: Array<{ tools?: Array<{ function: { name: string } }> }> = []
  const recordingProvider: GenerationProvider = { generation: model => ({
    protocol: 'chat-completions',
    model: createChatModel({
      model,
      baseURL: 'https://example.com/v1/',
      fetch: async (request: Request) => {
        requests.push(await request.json() as { tools?: Array<{ function: { name: string } }> })
        return new Response('data: {"choices":[{"index":0,"delta":{"content":"Observed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      },
    }),
    config: {
      model,
      baseURL: 'https://example.com/v1/',
    },
  }) }
  vi.mocked(useLLM(pinia).stream).mockImplementation(async (model, _provider, conversation, options) => {
    const resolveStep = options?.resolveStep
    await stream(model, recordingProvider, conversation, {
      ...options,
      resolveStep: resolveStep ? async () => ({ ...await resolveStep(), chatProvider: recordingProvider }) : undefined,
    })
  })
  const parent = sessions.activeSessionId
  await chat.send({ sessionId: parent, text: 'Use the selected observation tools.', messageId: 'owner-turn', tools: original.map(name => ({ name })) })
  const character = sessions.sessionMetas[parent]!.characterId
  const other = await sessions.createSession(character)
  await chat.notifyConversation(parent, { source: 'airi:terminal-settlement', messageId: 'notice-one', text: 'Controlled Terminal outcome. No new authorization.' }, {
    continueFrom: { turnId: sourceTurn, tools: selected.map(name => ({ name })) },
  })
  const actual = requests.at(-1)?.tools?.map(tool => tool.function.name).filter(name => names.includes(name)) ?? []
  console.info(JSON.stringify({ boundary: 'Real Chat stores, resolver, Core and SDK provider projection. Mock provider and executors.', original, selected, sourceTurn, actual, requestTools: requests.map(request => request.tools?.map(tool => tool.function.name)), dispatches: execute.mock.calls.length }))
  expect(actual).toEqual(expected)
  await chat.notifyConversation(parent, { source: 'airi:terminal-settlement', messageId: 'notice-two', text: 'Next controlled outcome.' }, {
    continueFrom: { turnId: 'notice-one', tools: names.map(name => ({ name })) },
  })
  const chained = requests.at(-1)?.tools?.map(tool => tool.function.name).filter(name => names.includes(name)) ?? []
  expect(chained).toEqual(expected)
  console.info(JSON.stringify({ boundary: 'Second Notice uses the first Notice as its exact source. A larger current selection cannot restore a dropped tool.', original, selected, chained, dispatches: execute.mock.calls.length }))
  expect(sessions.activeSessionId).toBe(other)
  expect(sessions.getSessionMessages(other)).toHaveLength(0)
  expect(sessions.getSessionMessages(parent).filter(message => message.role === 'user' && !message.notice)).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
})

// ROOT CAUSE:
// A cancelled send ends without an error, so a stopped task looked finished and reported a result to the conversation.
it('stops a running task without a result, while another task runs on', async () => {
  const { chat, sessions, recipes, prompts } = await setupChat(async (prompt, options) => {
    // The first task streams until it is stopped.
    if (prompt.includes('Watch the page.'))
      await new Promise<void>(resolve => options?.abortSignal?.addEventListener('abort', () => resolve(), { once: true }))
    return 'done'
  })
  await recipes.add({ name: 'Watch', description: 'Watches a page.', instructions: 'Watch the page.', keywords: [], background: true, enabled: true })
  await recipes.add({ name: 'Sum', description: 'Adds numbers.', instructions: 'Add the numbers.', keywords: [], background: true, enabled: true })
  const [watch, sum] = ['Watch', 'Sum'].map(name => recipes.recipes.find(recipe => recipe.name === name)!)
  const parent = sessions.activeSessionId

  // An empty send never runs, so an empty task is refused instead of ending as done.
  expect(await chat.startRecipe(watch!, { parentSessionId: parent, task: '  ' })).toEqual({ status: 'refused', reason: 'A background recipe needs a task.' })
  await chat.startRecipe(watch!, { parentSessionId: parent, task: 'the news page' })
  await chat.startRecipe(sum!, { parentSessionId: parent, task: '1 + 2' })

  // Each task runs in its own session, so the second one finishes while the first still runs.
  const statusOf = (name: string) => chat.backgroundTasks.find(task => task.recipeName === name)?.status
  await expect.poll(() => [statusOf('Watch'), statusOf('Sum')]).toEqual(['running', 'done'])
  await expect.poll(() => prompts.some(prompt => prompt.includes('The background task \\"Sum\\" finished.'))).toBe(true)

  const watching = chat.backgroundTasks.find(task => task.recipeName === 'Watch')!
  await chat.stopBackgroundTask(watching.sessionId)

  await expect.poll(() => sessions.sessionMetas[watching.sessionId]?.task?.status).toBe('interrupted')
  await waitForNotices(chat, sessions, parent, 1)
  expect(prompts.some(prompt => prompt.includes('The background task \\"Watch\\"'))).toBe(false)
})

// ROOT CAUSE:
// Each task kept its own session forever, and deleting one through deleteSession moved the character's selected conversation.
it.each([-1, 4])('keeps only the newest finished tasks without moving the selected conversation, with message limit %i', async (contextWindow) => {
  const { chat, sessions, recipes } = await setupChat(async () => 'checked', contextWindow)
  await recipes.add({ name: 'Check', description: 'Checks the weather.', instructions: 'Check the weather.', keywords: [], background: true, enabled: true })
  const check = recipes.recipes.find(recipe => recipe.name === 'Check')!
  const selected = sessions.activeSessionId
  const characterId = sessions.sessionMetas[selected]!.characterId

  for (let run = 0; run < 5; run++)
    await chat.startRecipe(check, { parentSessionId: selected, task: `run ${run}` })

  const taskSessions = () => Object.values(sessions.sessionMetas).filter(meta => meta.recipeId === check.id)
  await expect.poll(() => taskSessions().map(meta => meta.task?.status)).toEqual(['done', 'done', 'done'])

  await chat.dismissBackgroundTask(taskSessions()[0]!.sessionId)

  expect(taskSessions()).toHaveLength(2)
  expect(chat.backgroundTasks).toHaveLength(2)
  expect(sessions.activeSessionId).toBe(selected)
  expect(sessions.index?.characters[characterId]?.activeSessionId).toBe(selected)
  await waitForNotices(chat, sessions, selected, 5)
})

// A background recipe runs in its own session, so its steps never enter the conversation.
// The result returns as a notice that history keeps, marked as a notice and never as owner speech.
it('runs a keyword-triggered background recipe and keeps its result as a notice', async () => {
  const { chat, sessions, recipes, prompts } = await setupChat(async prompt => prompt.includes('Ask which game, then start it.') ? 'The owner wants porridge games.' : '')
  await recipes.add({ name: 'Game night', description: 'Starts a game when the owner wants to play.', instructions: 'Ask which game, then start it.', keywords: ['想玩粥了'], background: true, enabled: true })
  const parent = sessions.activeSessionId

  await chat.send({ sessionId: parent, text: '/想玩粥了 今天' })

  const ownerMessages = () => sessions.getSessionMessages(parent).filter(message => message.role === 'user')
  await waitForNotices(chat, sessions, parent, 1)
  expect(ownerMessages().filter(message => message.role === 'user' && !message.notice)).toHaveLength(1)
  expect(ownerMessages().find(message => message.role === 'user' && message.notice)).toMatchObject({ notice: { source: 'recipe:Game night' } })
  expect(prompts.find(prompt => prompt.includes('Ask which game, then start it.'))).toContain('The owner said: /想玩粥了 今天')
  // The conversation knows that the recipe runs, and never reads its steps.
  const conversation = prompts[0]!
  expect(conversation).toContain('It runs in the background for this message')
  expect(conversation).not.toContain('Ask which game, then start it.')
})

/**
 * Answers the reply with one recipe tool call, like a model that hands the rest of the message to the recipe.
 * `name` runs at call time, so a test can name a recipe by an ID that exists only after setup.
 */
function replyWithRecipeCall(name: () => string) {
  let result: string | undefined
  return {
    result: () => JSON.parse(result!),
    reply: async (prompt: string, options?: LlmStreamOptions) => {
      if (result === undefined && prompt.includes('It runs in the background for this message')) {
        const tools = typeof options?.tools === 'function' ? await options.tools() : options?.tools
        const useRecipe = tools?.find(tool => tool.name === USE_RECIPE_TOOL_NAME) as ExecutableTool | undefined
        result = String(await useRecipe!.execute({ recipe: name(), task: 'Tell a story about the sea.' }, { callId: 'call' }))
      }
      return 'done'
    },
  }
}

/** Lists the recipe IDs of the task sessions that a conversation started. */
function taskRecipeIds(sessions: ReturnType<typeof useChatSessionStore>, parentSessionId: string) {
  return Object.values(sessions.sessionMetas).filter(meta => meta.parentSessionId === parentSessionId && meta.task).map(meta => meta.recipeId)
}

// ROOT CAUSE:
// The code word started the recipe, and the reply called the recipe tool to start it again.
// Each run sent its own notice, so the character answered the same request twice.
it('refuses a second start of a background recipe that the code word of the message started', async () => {
  const call = replyWithRecipeCall(() => 'Quick check')
  const { chat, sessions, recipes } = await setupChat(call.reply)
  await recipes.add({ name: 'Quick check', description: 'Counts to five.', instructions: 'Count to five.', keywords: ['/quick-check'], background: true, enabled: true })
  const parent = sessions.activeSessionId

  await chat.send({ sessionId: parent, text: '/quick-check, and tell me a story about the sea.' })

  await waitForNotices(chat, sessions, parent, 1)
  expect(call.result()).toMatchObject({ status: 'refused', name: 'Quick check' })
  expect(taskRecipeIds(sessions, parent)).toHaveLength(1)
})

// A code word start that fails leaves no task, so the recipe tool can still start the recipe.
it('lets the recipe tool start a background recipe when the code word start failed', async () => {
  const call = replyWithRecipeCall(() => 'Quick check')
  const { chat, sessions, recipes } = await setupChat(call.reply)
  await recipes.add({ name: 'Quick check', description: 'Counts to five.', instructions: 'Count to five.', keywords: ['/quick-check'], background: true, enabled: true })
  const parent = sessions.activeSessionId
  vi.spyOn(sessions, 'createSession').mockRejectedValueOnce(new Error('The task session could not open.'))

  await chat.send({ sessionId: parent, text: '/quick-check, and tell me a story about the sea.' })

  await waitForNotices(chat, sessions, parent, 1)
  expect(call.result()).toMatchObject({ status: 'started', name: 'Quick check' })
  expect(taskRecipeIds(sessions, parent)).toHaveLength(1)
})

// Two recipes can share a name. The guard follows the recipe ID that the code word started.
it('starts a background recipe that the tool names by id beside the one that the code word started', async () => {
  let weatherId = ''
  const call = replyWithRecipeCall(() => weatherId)
  const { chat, sessions, recipes } = await setupChat(call.reply)
  await recipes.add({ name: 'Check', description: 'Checks the weather.', instructions: 'Check the weather.', keywords: [], background: true, enabled: true })
  await recipes.add({ name: 'Count', description: 'Counts to five.', instructions: 'Count to five.', keywords: ['/quick-check'], background: true, enabled: true })
  const weather = recipes.recipes.find(recipe => recipe.instructions === 'Check the weather.')!
  const count = recipes.recipes.find(recipe => recipe.instructions === 'Count to five.')!
  weatherId = weather.id
  const parent = sessions.activeSessionId

  await chat.send({ sessionId: parent, text: '/quick-check, and tell me a story about the sea.' })

  await waitForNotices(chat, sessions, parent, 2)
  expect(call.result()).toMatchObject({ status: 'started', name: 'Check' })
  expect(taskRecipeIds(sessions, parent).sort()).toEqual([weather.id, count.id].sort())
})

// ROOT CAUSE:
// A background recipe ran with no tools, so a task that needed computer use lost it when it ran.
// The owner approved the recipe, so every recipe run uses every registered tool.
it('runs a recipe with every registered tool', async () => {
  const { pinia, chat, sessions, recipes } = await setupChat(async () => 'done')
  const toolsetPrompts = useLlmToolsetPromptsStore(pinia)
  toolsetPrompts.registerToolsetPrompts('mcp-tools', [{ id: 'agent-execution', content: MCP_AGENT_EXECUTION_PROMPT }])
  useLlmToolsStore(pinia).addTools({
    id: 'computer-use',
    name: 'computer_use',
    description: 'Controls the desktop.',
    inputSchema: { schema: { type: 'object', properties: {} } },
    requiresExplicitSelection: true,
    execute: async () => 'ok',
  })
  await recipes.add({ name: 'Tidy up', description: '', instructions: 'Tidy the desktop.', background: true, keywords: [], enabled: true })
  const tidy = recipes.recipes.find(recipe => recipe.name === 'Tidy up')!

  const parent = sessions.activeSessionId
  await chat.startRecipe(tidy, { parentSessionId: parent, task: 'Tidy the desktop now.' })

  const task = () => Object.values(sessions.sessionMetas).find(meta => meta.recipeId === tidy.id)
  await expect.poll(() => task() && sessions.getSessionMessages(task()!.sessionId).find(message => message.role === 'user')?.tools).toContainEqual({ name: 'computer_use' })
  expect(toolsetPrompts.activeToolsetPrompt).toContain(MCP_AGENT_EXECUTION_PROMPT)
  await waitForNotices(chat, sessions, parent, 1)
})

it.each([
  { mode: 'off', prefix: 'settled' },
  { mode: 'synchronous', prefix: 'settled' },
  { mode: 'background', prefix: 'settled' },
  { mode: 'background', prefix: 'in-flight' },
  { mode: 'background', prefix: 'edited' },
] as const)('uses $mode scheduling with a $prefix prefix and preserves the session history', async ({ mode, prefix }) => {
  const { pinia, chat, sessions, stream } = await setupChat(async () => '')
  const flags = useFeatureFlagsStore(pinia)
  if (mode === 'synchronous' || prefix === 'in-flight') {
    flags.setVariant(CONVERSATION_COMPACT_FLAG.key, mode)
    flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
  }
  const releaseForeground = Promise.withResolvers<void>()
  const releaseFourthTool = Promise.withResolvers<void>()
  const note = 'Earlier fixture visual facts.'
  const replacement = 'Updated fixture visual facts.'
  const changed = prefix !== 'settled'
  const requests: Array<{ summary: boolean, body: { messages: Array<{ role: string, content?: unknown }>, tools?: Array<{ function: { name: string } }> } }> = []
  let foregroundRequests = 0
  let completedSummaries = 0
  let summaryRequests = 0
  let observations = 0
  const observer = vi.fn(async () => {
    observations++
    if (prefix === 'in-flight' && observations === 4)
      await releaseFourthTool.promise
    return [{ type: 'image' as const, data: `data:image/png;base64,${'A'.repeat(100000)}` }, { type: 'text' as const, text: `Observation ${observations}. Read-only receipt.` }]
  })
  useLlmToolsStore(pinia).addTools({ id: 'fixture-read', name: 'fixture_read', inputSchema: { schema: { type: 'object', properties: {} } }, execute: observer })
  const recordingProvider: GenerationProvider = { generation: model => ({
    protocol: 'chat-completions',
    model: createChatModel({
      model,
      baseURL: 'https://example.com/v1/',
      fetch: async (request: Request) => {
        const body = await request.json() as { messages: Array<{ role: string, content?: unknown }>, tools?: Array<{ function: { name: string } }> }
        const summary = String(body.messages[0]?.content).startsWith('Summarize earlier observations')
        requests.push({ summary, body })
        if (summary) {
          summaryRequests++
        }
        else {
          foregroundRequests++
          if (mode === 'background' && foregroundRequests === 6)
            await releaseForeground.promise
        }
        const callsTool = !summary && foregroundRequests < 5
        const chunk = { choices: [{ index: 0, delta: callsTool
          ? { tool_calls: [{ index: 0, id: `observe-${foregroundRequests}`, type: 'function', function: { name: 'fixture_read', arguments: '{}' } }] }
          : { content: summary ? (changed && summaryRequests > 1 ? replacement : note) : 'Observed the fixture.' }, finish_reason: callsTool ? 'tool_calls' : 'stop' }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    }),
    config: {
      model,
      baseURL: 'https://example.com/v1/',
    },
  }) }
  vi.mocked(useLLM(pinia).stream).mockImplementation(async (model, _provider, conversation, options) => {
    const resolveStep = options?.resolveStep
    await stream(model, recordingProvider, conversation, {
      ...options,
      resolveStep: resolveStep ? async () => ({ ...await resolveStep(), chatProvider: recordingProvider }) : undefined,
    })
    if (options?.taskTools)
      completedSummaries++
  })
  const owner = sessions.activeSessionId
  const initial = chat.send({ sessionId: owner, text: 'Observe this fixture four times.' })
  try {
    if (prefix === 'in-flight') {
      await expect.poll(() => observations).toBe(4)
      // The in-flight Compact snapshot must not start while the last tool result is pending.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaryRequests).toBe(0)
    }
  }
  finally {
    releaseFourthTool.resolve()
    await initial
  }
  expect(observer).toHaveBeenCalledTimes(4)
  expect(foregroundRequests).toBe(5)
  const history = sessions.getSessionMessages(owner)
  expect(history.filter(message => message.role === 'user')).toHaveLength(1)
  expect(history.filter(message => message.role === 'assistant')).toHaveLength(1)
  const assistant = history.find(message => message.role === 'assistant')
  expect(assistant?.role === 'assistant' && assistant.generationTranscript?.rounds).toHaveLength(5)
  expect(JSON.stringify(history)).not.toContain('Earlier fixture visual facts.')
  expect(JSON.stringify(history)).toContain('A'.repeat(100000))
  const currentWireHas = (value: string) => JSON.stringify(requests.findLast(request => !request.summary)?.body).includes(value)
  if (mode === 'background') {
    const storedRows = history.length
    let original = JSON.stringify(history)
    if (prefix === 'in-flight')
      await expect.poll(() => completedSummaries).toBe(1)
    flags.setVariant(CONVERSATION_COMPACT_FLAG.key, 'background')
    flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
    const foreground = chat.send({ sessionId: owner, text: 'Read the settled observations without tools.' })
    try {
      await expect.poll(() => foregroundRequests).toBe(6)
      // The old snapshot can finish, but no new summary can start during the live foreground request.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaryRequests).toBe(prefix === 'in-flight' ? 1 : 0)
      expect(currentWireHas(note)).toBe(false)
    }
    finally {
      releaseForeground.resolve()
      await foreground
    }

    if (prefix === 'edited') {
      await expect.poll(() => completedSummaries).toBe(1)
      const saved = sessions.getSessionMessages(owner).map(message => toRaw(message))
      const before = saved.find(message => message.role === 'user')
      expect(before?.id).toBeDefined()
      await sessions.replaceSessionHistory(owner, saved.map(message => message.role === 'user' && message.id === before?.id
        ? { ...message, content: 'Observe the revised fixture.' }
        : message))
      original = JSON.stringify(sessions.getSessionMessages(owner).slice(0, storedRows))
      await chat.send({ sessionId: owner, text: 'Read the edited observations.' })
      expect(currentWireHas(note)).toBe(false)
      expect(currentWireHas('Observe the revised fixture.')).toBe(true)
    }

    // A changed prefix must not reuse the first result. The next settled snapshot can still compact.
    await expect.poll(() => completedSummaries).toBe(changed ? 2 : 1)
    await chat.send({ sessionId: owner, text: 'Continue without another tool call.' })
    expect(observer).toHaveBeenCalledTimes(4)
    expect(JSON.stringify(sessions.getSessionMessages(owner).slice(0, storedRows)) === original).toBe(true)
  }
  const expectedSummaries = mode === 'off' ? 0 : mode === 'background' && !changed ? 1 : 2
  await expect.poll(() => completedSummaries).toBe(expectedSummaries)
  const summaries = requests.filter(request => request.summary)
  expect(summaries).toHaveLength(expectedSummaries)
  expect(summaries.every(request => !request.body.tools?.length)).toBe(true)
  if (mode === 'synchronous')
    expect(JSON.stringify(summaries[1]!.body.messages).includes(note)).toBe(true)
  if (changed)
    expect(currentWireHas(note)).toBe(false)
  expect(currentWireHas(changed ? replacement : note)).toBe(mode !== 'off')
  const other = await sessions.createSession(sessions.sessionMetas[owner]!.characterId)
  await chat.send({ sessionId: other, text: 'Another session question.' })
  expect(JSON.stringify(requests.at(-1)?.body)).not.toContain('Earlier fixture visual facts.')
  expect(JSON.stringify(requests.at(-1)?.body)).not.toContain('Read-only receipt.')
  console.info(JSON.stringify({ boundary: 'Real Chat stores, resolver, SDK and summary stream. Controlled provider and read-only fixture.', mode, observations, foregroundRequests, summaryRequests: summaries.length, summaryTools: summaries[0]?.body.tools, persistedMessages: history.length }))
})

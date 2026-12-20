import type { ChatDelivery } from '@proj-airi/stage-shared/chat-request'
import type { ChatStreamEventContext, StreamingAssistantMessage } from '@proj-airi/stage-ui/types/chat'

import type { ElectronMcpCallToolResult, ElectronMcpRendererReceipt } from '../../../shared/eventa'

import { chatContentToInputSegments, createChatHooks } from '@proj-airi/core-agent'
import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { deserializeFollowerSnapshot } from '@proj-airi/stage-ui/libs/pinia/replicated-chat-history'
import { resolveLlmTools } from '@proj-airi/stage-ui/stores/ai/chat-llm/tool-resolver'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { hasLiveInputDelivery } from '@proj-airi/stage-ui/stores/live-computer-use-receipts'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { expect, it, onTestFinished, vi } from 'vitest'

import * as v from 'valibot'

import { forRenderer, markBundledAction } from '../../../main/services/airi/mcp-servers/renderer-receipt'
import { chatDeliveryChanged } from '../../../shared/eventa/terminal-approval'
import { useTamagotchiMcpToolsStore } from './mcp'

const call = vi.fn<() => Promise<ElectronMcpCallToolResult & { rendererReceipt?: ElectronMcpRendererReceipt }>>()
const finish = vi.fn<(_: { requestId: string, delivery?: ChatDelivery }) => Promise<boolean>>()
let hooks: ReturnType<typeof createChatHooks>
let stored: StreamingAssistantMessage
let followerHistory: readonly StreamingAssistantMessage[] | undefined
let ended: (event: { body: { sessionId: string, turnId: string, status: string } }) => void

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext } = await import('@moeru/eventa')
  const local = createContext()
  return {
    useElectronEventaContext: () => ({ value: local }),
    useElectronEventaInvoke: (event: { receiveEvent: { id: string } }) => {
      const id = event.receiveEvent.id
      if (id.endsWith('mcp:call-tool-receive'))
        return call
      if (id.endsWith('mcp:list-tools-receive'))
        return async () => [{ serverName: 'airi-terminal', toolName: 'computer_act', name: 'airi-terminal::computer_act', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }]
      if (id.endsWith('mcp:get-runtime-status-receive'))
        return async () => ({ servers: [{ name: 'airi-terminal', state: 'running' }] })
      if (id.endsWith('chat-request:register-receive'))
        return async () => ({ requestId: 'request' })
      if (id.endsWith('chat-request:finish-receive'))
        return finish
      return async () => ({})
    },
  }
})

vi.mock('@proj-airi/stage-ui/services/speech/bus', () => ({
  voiceGenerationEnded: 'ended',
  getSpeechBusContext: () => ({
    on: (_event: unknown, callback: typeof ended) => {
      ended = callback
      return () => {}
    },
  }),
}))
vi.mock('@proj-airi/stage-ui/stores/chat', () => ({ useChatStore: () => ({ ...hooks, getSessionMessagesIfLoaded: () => followerHistory ?? [stored] }) }))
vi.mock('@proj-airi/stage-ui/stores/mcp', () => ({ useMcpStore: () => ({}) }))
vi.mock('@proj-airi/stage-ui/stores/modules/consciousness', () => ({ useConsciousnessStore: () => ({}) }))
vi.mock('@proj-airi/stage-ui/composables/text-generation', () => ({ useTextGeneration: () => ({}) }))
vi.mock('@proj-airi/stage-ui/stores/mods/api/channel-server', () => ({ useModsServerChannelStore: vi.fn() }))
vi.mock('./auto-approval-review-run', () => ({ runAutoApprovalReview: vi.fn() }))
vi.mock('./built-in', () => ({ artistryToolReferences: [] }))

const context: ChatStreamEventContext = {
  sessionId: 'session',
  turnId: 'turn',
  message: { id: 'generation', role: 'user', content: '' },
  contexts: {},
  composedMessage: [],
}

const owner = { sessionId: 'session', turnId: 'turn', requestId: 'request', toolCallId: 'call' }
const channel = { bundled: true, direct: true, current: true, aborted: false, actionKind: 'click', decisionId: 'd1' }
function shot(capture: boolean) {
  return {
    dispatchOutcome: 'response_received' as const,
    content: [{ type: 'text', text: 'Clicked.' }, ...(capture ? [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] : [])],
    structuredContent: {
      status: 'executed',
      action: 'click',
      policy: { requiresApproval: true },
      modelDecision: { kind: 'model_decision', toolName: 'computer_act', action: { kind: 'click' }, decisionId: 'd1' },
      authorization: { kind: 'authorization', source: 'host', status: 'granted' },
      execution: { kind: 'execution', executionId: 'e1', status: 'delivered', dispatch: 'accepted', doNotReplay: false },
      businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
      backendResult: { performed: true },
    },
  }
}

// https://github.com/moeru-ai/airi/pull/3803#discussion_r4903329053
// ROOT CAUSE:
// The vision model replaces the image before Chat records both copies of the result.
// Check the same image or description in both copies and require the private Host receipt.
it.each(['live', 'declined', 'disconnected', 'described', 'unreadable', 'described unowned', 'text live', 'text unowned', 'text mismatch', 'unowned', 'mismatch', 'duplicate', 'cancelled', 'wrong execution', 'wrong transcript', 'wrong arguments'] as const)('keeps private IPC metadata out of the model and transcript: %s', async (scenario) => {
  const pinia = createPinia()
  setActivePinia(pinia)
  onTestFinished(() => disposePinia(pinia))
  hooks = createChatHooks()
  followerHistory = undefined
  const confirmation = Promise.withResolvers<boolean>()
  finish.mockReset().mockReturnValue(confirmation.promise)
  const store = useTamagotchiMcpToolsStore()
  await store.refresh()
  await hooks.emitBeforeSendHooks('Test', context)
  const described = scenario.startsWith('described') || scenario === 'unreadable'
  const [tool] = await resolveLlmTools({
    describeImage: described ? async () => scenario === 'unreadable' ? '' : 'An editor.' : undefined,
    builtInTools: [],
    debugTools: [],
    webSearchTools: [],
    sparkCommandTools: [],
    activeTools: useLlmToolsStore().activeTools,
    attribution: { sessionId: context.sessionId, turnId: context.turnId },
  })
  expect(tool!.name).toBe('computer_act')
  const capture = !scenario.startsWith('text ')
  const reply = shot(capture)
  markBundledAction(reply, { ...owner, requestId: scenario.endsWith('mismatch') ? 'other' : owner.requestId }, { ...channel, bundled: !scenario.endsWith('unowned') })
  call.mockResolvedValue(forRenderer(reply))
  const execute = () => tool!.execute({}, { callId: 'call' })
  const parts = await execute()
  if (scenario === 'duplicate')
    await execute()
  expect(parts).toEqual(capture
    ? [
        { type: 'text', text: 'Clicked.' },
        described
          ? { type: 'text', text: scenario === 'unreadable' ? 'The vision model failed to read this image.' : '[Image description from the vision model]\nAn editor.\n[End image description]' }
          : { type: 'image', data: 'data:image/png;base64,AA==' },
        { type: 'text', text: JSON.stringify({ dispatchOutcome: 'response_received', structuredContent: reply.structuredContent }) },
      ]
    : JSON.stringify(reply))
  expect(JSON.stringify(parts)).not.toContain('rendererReceipt')
  const textPart = v.object({ type: v.literal('text'), text: v.string() })
  const projected = capture
    ? v.parse(v.tuple([textPart, v.union([textPart, v.pipe(
        v.object({ type: v.literal('image'), data: v.string() }),
        v.transform(part => ({ type: 'image_url' as const, image_url: { url: part.data } })),
      )]), textPart]), parts)
    : v.parse(v.string(), parts)
  const output = chatContentToInputSegments(projected)

  const toolCall = { toolName: 'computer_act', toolCallId: 'call', toolCallType: 'function' as const, args: '{}' }
  const result = { type: 'tool-call-result' as const, id: 'call', result: projected }
  stored = {
    role: 'assistant',
    id: 'reply',
    content: '',
    slices: [{ type: 'tool-call', toolCall }],
    tool_results: [result],
    generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'turn/0',
        modelCall: { model: 'fixture', finishReason: 'stop' },
        projectionIssues: [],
        content: [{ type: 'tool', invocationId: 'turn/0/call' }],
        toolInvocations: [{ id: 'turn/0/call', callId: 'call', name: 'computer_act', arguments: '{}', execution: { status: 'succeeded', output } }],
      }],
    },
  }
  if (scenario === 'wrong execution' && Array.isArray(projected))
    projected[2].text = projected[2].text.replaceAll('e1', 'another')
  if (scenario === 'wrong transcript') {
    const execution = stored.generationTranscript!.rounds[0]!.toolInvocations[0]!.execution
    if (execution.status === 'succeeded')
      execution.output = [{ type: 'text', text: 'Different output.' }]
  }
  if (scenario === 'wrong arguments')
    toolCall.args = '{"action":"other"}'
  const original = JSON.stringify(stored)
  await hooks.emitAssistantMessageHooks({ ...stored }, '', context)
  expect(hasLiveInputDelivery(stored, 0, toolCall, result)).toBe(false)
  ended({ body: { sessionId: 'session', turnId: 'turn', status: scenario === 'cancelled' ? 'cancelled' : 'finished' } })
  expect(hasLiveInputDelivery(stored, 0, toolCall, result)).toBe(false)
  if (scenario === 'disconnected')
    confirmation.reject(new Error('Disconnected'))
  else
    confirmation.resolve(scenario !== 'declined')
  await confirmation.promise.catch(() => {})
  const live = ['live', 'text live', 'described', 'unreadable'].includes(scenario)
  expect(hasLiveInputDelivery(stored, 0, toolCall, result)).toBe(live)
  expect(JSON.stringify(stored)).toBe(original)
  const delivery = finish.mock.calls[0]?.[0].delivery
  if (scenario === 'declined' || scenario === 'disconnected') {
    expect(delivery).toBeDefined()
    return
  }
  if (!live) {
    expect(delivery).toBeUndefined()
    return
  }
  expect(delivery).toEqual({
    sessionId: 'session',
    turnId: 'turn',
    requestId: 'request',
    replyId: 'reply',
    calls: [{ callId: 'call', executionId: 'e1', index: 0, invocationId: 'turn/0/call', hasImage: capture }],
  })
  const ipc = useElectronEventaContext().value
  const snapshot = deserializeFollowerSnapshot({ sessionMessages: { [context.sessionId]: [stored] } })
  followerHistory = snapshot.sessionMessages[context.sessionId] as StreamingAssistantMessage[]
  stored = followerHistory[0]!
  const copy = stored.slices[0]!
  if (copy.type !== 'tool-call')
    throw new Error('Expected the replicated call.')
  const follower = () => hasLiveInputDelivery(stored, 0, copy.toolCall, { type: 'tool-call-result', ...stored.tool_results[0]! })
  expect(follower()).toBe(false)
  await ipc.emit(chatDeliveryChanged, structuredClone(delivery!))
  expect(follower()).toBe(true)
  await ipc.emit(chatDeliveryChanged, { requestId: 'other' })
  expect(follower()).toBe(true)
  await ipc.emit(chatDeliveryChanged, { requestId: 'request' })
  expect(follower()).toBe(false)
  expect(JSON.stringify(stored)).toBe(original)
})

import type { ChatSlices, ChatSlicesToolCall, ChatSlicesToolCallResult, ChatStreamEventContext, StreamingAssistantMessage } from '../../../../types/chat'
import type { ToolCallGroupItem } from './tool-call-group'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { reactive, toRaw } from 'vue'
import { createI18n } from 'vue-i18n'

import AssistantItem from './assistant-item.vue'
import ChatToolCallGroup from './tool-call-group.vue'

import { chatSessionsRepo } from '../../../../database/repos/chat-sessions.repo'
import { createLiveComputerUseReceipts } from '../../../../stores/live-computer-use-receipts'
import { groupToolCallSlices } from './tool-call-group'
import { createToolCallResultLookup } from './tool-call-results'

const items: ToolCallGroupItem[] = [
  { sliceIndex: 1, key: 'call-light#0', toolCall: { toolCallId: 'call-light', toolCallType: 'function', toolName: 'home_assistant_call_service', args: '{"entity_id":"light.bedroom"}' } },
  { sliceIndex: 3, key: 'call-search#0', toolCall: { toolCallId: 'call-search', toolCallType: 'function', toolName: 'web_search', args: '{"query":"village"}' } },
]

// The group reads registered tool icons from the tools store.
let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => disposePinia(pinia))

function mount(results: Record<number, ChatSlicesToolCallResult>, calls = items, state: { interrupted?: boolean, streaming?: boolean } = {}) {
  return render(ChatToolCallGroup, {
    // These tests cover the grouping, so no tool has a widget.
    props: { ...state, items: calls, resultOf: (sliceIndex: number) => results[sliceIndex], widgets: {} },
    global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  })
}

const context: ChatStreamEventContext = {
  sessionId: 'session',
  turnId: 'turn',
  message: { id: 'generation', role: 'user', content: '' },
  contexts: {},
  composedMessage: [],
}

const deliveryText = JSON.stringify({
  dispatchOutcome: 'response_received',
  structuredContent: {
    status: 'executed',
    modelDecision: { kind: 'model_decision', toolName: 'computer_act' },
    authorization: { kind: 'authorization', source: 'host', status: 'granted' },
    execution: { kind: 'execution', executionId: 'e1', status: 'delivered', dispatch: 'accepted', doNotReplay: false },
    businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
  },
})

function capturedReply(): StreamingAssistantMessage {
  return {
    role: 'assistant',
    id: 'reply',
    content: '',
    slices: [{ type: 'tool-call', toolCall: { toolName: 'computer_act', toolCallId: 'call', toolCallType: 'function', args: '{}' } }],
    tool_results: [{ id: 'call', result: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }, { type: 'text', text: deliveryText }] }],
    generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'turn/0',
        modelCall: { model: 'fixture', finishReason: 'stop' },
        content: [{ type: 'tool', invocationId: 'turn/0/call' }],
        projectionIssues: [],
        toolInvocations: [{
          id: 'turn/0/call',
          callId: 'call',
          name: 'computer_act',
          arguments: '{}',
          execution: { status: 'succeeded', output: [{ type: 'image', url: 'data:image/png;base64,AA==' }, { type: 'text', text: deliveryText }] },
        }],
      }],
    },
  }
}

describe('tool call group', () => {
  it('shows live delivery after settlement and reopens the stored reply as unknown', async () => {
    const receipts = createLiveComputerUseReceipts()
    const message = capturedReply()
    const stored = reactive({ ...message })
    receipts.begin(context, 'request')
    receipts.reserve('request', { sessionId: context.sessionId, turnId: context.turnId, toolCallId: 'call' })!('e1', true)
    const view = render(AssistantItem, {
      props: { label: 'AIRI', message: stored },
      global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] },
    })
    const unknown = 'Outcome unknown. Check the current state before retrying.'
    const delivered = 'The tool reports authorization and input delivery. Task not verified.'
    const manualCheckText = 'Check the expected result in the app, such as the saved file or changed value. A matching window title alone does not verify it. If you cannot tell, do not repeat the action.'
    await expect.element(view.getByText(unknown)).toBeVisible()
    receipts.bind('request', context, message, [stored])
    await expect.element(view.getByText(unknown)).toBeVisible()
    receipts.end('session', 'request', true)
    await expect.element(view.getByText(delivered)).toBeVisible()
    await view.getByText(delivered).click()
    await expect.element(view.getByText(manualCheckText)).not.toBeInTheDocument()
    await expect.element(view.getByRole('button', { name: 'Run again' })).not.toBeInTheDocument()
    const sessionId = crypto.randomUUID()
    const reopening = createPinia()
    try {
      await chatSessionsRepo.saveSession(sessionId, {
        meta: { sessionId, userId: 'test-user', characterId: 'default', createdAt: 0, updatedAt: 0 },
        messages: [toRaw(stored)],
      })
      view.unmount()
      const record = await chatSessionsRepo.getSession(sessionId)
      const restored = record?.messages[0]
      expect(restored).toMatchObject({ id: message.id, tool_results: message.tool_results, generationTranscript: message.generationTranscript })
      if (restored?.role !== 'assistant')
        throw new Error('Expected the stored assistant reply.')

      const reopened = render(AssistantItem, {
        props: { label: 'AIRI', message: restored },
        global: { plugins: [reopening, createI18n({ legacy: false, locale: 'en', messages: { en } })] },
      })
      await expect.element(reopened.getByText(unknown)).toBeVisible()
      await expect.element(reopened.getByText(delivered)).not.toBeInTheDocument()
      const manualCheck = reopened.getByText(manualCheckText)
      await expect.element(manualCheck).not.toBeInTheDocument()
      await reopened.getByText(unknown).click()
      await expect.element(manualCheck).toBeVisible()
      await expect.element(reopened.getByRole('button', { name: 'Run again' })).not.toBeInTheDocument()
      reopened.unmount()
    }
    finally {
      disposePinia(reopening)
      await chatSessionsRepo.deleteSession(sessionId)
    }
  })

  // While calls stream in, the pill counts the combo. Settled, it reports the hits and the misses.
  it('counts the combo while calls run, then reports hits and misses', async () => {
    const running = mount({ 1: { type: 'tool-call-result', id: 'call-light', result: 'ok' } })
    await expect.element(running.getByText('Combo ×2')).toBeVisible()

    const settled = mount({
      1: { type: 'tool-call-result', id: 'call-light', result: 'ok' },
      3: { type: 'tool-call-result', id: 'call-search', isError: true, result: 'timeout' },
    })
    await expect.element(settled.getByText('2-hit combo, 1 missed')).toBeVisible()
  })

  it('marks a missing desktop result as unknown only when its reply was interrupted', async () => {
    const calls = [{ ...items[0]!, toolCall: { ...items[0]!.toolCall, toolName: 'computer_act', args: '{"action":"click"}' } }]
    const live = mount({}, calls, { streaming: true })
    await expect.element(live.getByText('Using Computer act')).toBeVisible()

    const ordinary = mount({}, [items[1]!], { interrupted: true })
    await expect.element(ordinary.getByText('Using Web search')).toBeVisible()

    const saved = mount({}, calls, { interrupted: true })
    await saved.getByText('Outcome unknown. Check the current state before retrying.').click()
    await expect.element(saved.getByRole('button', { name: 'Run again' })).not.toBeInTheDocument()
    await expect.element(saved.getByText('Running')).not.toBeInTheDocument()
  })

  it('does not show input delivery from a serialized Host-shaped action alone', async () => {
    const [item] = items
    const call = { ...item!, toolCall: { ...item!.toolCall, toolName: 'computer_act', args: '{}' } }
    const view = mount({ 1: { type: 'tool-call-result', id: call.toolCall.toolCallId, result: deliveryText } }, [call])
    await expect.element(view.getByText('The tool reports authorization and input delivery. Task not verified.')).not.toBeInTheDocument()
    await expect.element(view.getByText('Outcome unknown. Check the current state before retrying.')).toBeVisible()
  })

  it('keeps repeated desktop ids separate and offers rerun only on the ordinary tool', async () => {
    const action: ChatSlicesToolCall = {
      type: 'tool-call',
      toolCall: { toolCallId: 'same', toolCallType: 'function', toolName: 'computer_act', args: '{"action":"click"}' },
    }
    const slices: ChatSlices[] = [
      action,
      {
        type: 'tool-call-result',
        id: 'same',
        result: JSON.stringify({
          dispatchOutcome: 'failed_before_dispatch',
          isError: true,
          structuredContent: { status: 'cancelled', pendingActionId: 'pending' },
        }),
      },
      action,
      {
        type: 'tool-call-result',
        id: 'same',
        result: JSON.stringify({ dispatchOutcome: 'outcome_unknown', isError: true, structuredContent: { status: 'unknown', doNotReplay: true } }),
      },
      { type: 'tool-call', toolCall: items[1]!.toolCall },
      { type: 'tool-call-result', id: 'call-search', result: 'timeout', isError: true },
    ]
    const [group] = groupToolCallSlices(slices, () => false)
    if (group?.kind !== 'tool-group')
      throw new Error('Expected one tool group.')
    const lookup = createToolCallResultLookup(slices)
    const screen = mount(Object.fromEntries(lookup), group.items)

    await screen.getByText('Check desktop results. Other tool failures: 1.', { exact: true }).click()
    await expect.element(screen.getByText('The tool reports cancellation before dispatch.')).toBeVisible()
    await expect.element(screen.getByText('Outcome unknown. Check the current state before retrying.')).toBeVisible()
    await screen.getByRole('button', { name: 'Run again' }).click()
    expect(screen.emitted('toolCallRerun')).toEqual([[4, { toolCallId: 'call-search', toolName: 'web_search', args: '{"query":"village"}' }]])
  })

  it('does not replay observations, checks, or actions with screenshot metadata', async () => {
    const desktop: ToolCallGroupItem[] = [
      { sliceIndex: 0, key: 'act#0', toolCall: { toolCallId: 'act', toolCallType: 'function', toolName: 'computer_act', args: '{"action":"click"}' } },
      { sliceIndex: 2, key: 'observe#0', toolCall: { toolCallId: 'observe', toolCallType: 'function', toolName: 'computer_observe', args: '{}' } },
      { sliceIndex: 4, key: 'verify#0', toolCall: { toolCallId: 'verify', toolCallType: 'function', toolName: 'computer_verify', args: '{"check":"window_title","expected":"Editor"}' } },
    ]
    const metadata = {
      dispatchOutcome: 'response_received',
      structuredContent: {
        status: 'executed',
        modelDecision: { kind: 'model_decision', toolName: 'computer_act' },
        authorization: { kind: 'authorization', status: 'granted', source: 'host' },
        execution: { kind: 'execution', status: 'delivered', executionId: 'e1', dispatch: 'accepted', doNotReplay: false },
        businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
      },
    }
    const evidence = { check: 'window_title', expected: 'Editor', windowState: 'matched', evidenceScope: 'window_state' }
    const results: Record<number, ChatSlicesToolCallResult> = {
      0: {
        type: 'tool-call-result',
        id: 'act',
        result: [
          { type: 'text', text: 'Input delivered.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
          { type: 'text', text: JSON.stringify(metadata) },
        ],
      },
      2: { type: 'tool-call-result', id: 'observe', result: JSON.stringify({ dispatchOutcome: 'response_received', content: [{ type: 'text', text: 'snapshot' }] }) },
      4: {
        type: 'tool-call-result',
        id: 'verify',
        result: JSON.stringify({
          dispatchOutcome: 'response_received',
          structuredContent: {
            status: 'window_state_matched',
            ...evidence,
            businessVerification: { ...evidence, kind: 'business_verification', status: 'unknown' },
          },
        }),
      },
    }
    const screen = mount(results, desktop)
    await screen.getByText('Check desktop results. Tool calls: 3.', { exact: true }).click()
    await expect.element(screen.getByText('Outcome unknown. Check the current state before retrying.')).toBeVisible()
    await expect.element(screen.getByText('Observation call returned. Task not verified.')).toBeVisible()
    await expect.element(screen.getByText('The tool reports a window match. Task not verified.')).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Run again' })).not.toBeInTheDocument()
  })

  // The rerun action moved from the old per-call card onto each call row. It must still send the original call.
  it('reruns a call with its slice index and original arguments', async () => {
    const screen = mount({
      1: { type: 'tool-call-result', id: 'call-light', result: 'ok' },
      3: { type: 'tool-call-result', id: 'call-search', result: 'found' },
    })

    await screen.getByText('2-hit combo', { exact: true }).click()
    await screen.getByRole('button', { name: 'Run again' }).nth(1).click()

    expect(screen.emitted('toolCallRerun')).toEqual([[3, { toolCallId: 'call-search', toolName: 'web_search', args: '{"query":"village"}' }]])
  })
})

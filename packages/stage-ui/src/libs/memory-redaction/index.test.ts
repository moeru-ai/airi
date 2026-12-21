import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { MemoryEntry } from '../../types/memory'
import type { MemoryChatSession } from './index'

import { describe, expect, it } from 'vitest'

import { isMemoryCandidate, maskMemoryMessages, planMemoryRedactions } from './index'

const current: MemoryEntry = {
  id: 'budget',
  persona: 'card',
  updatedAt: 20,
  body: '预算六千元',
  description: '图纸预算',
  source: { sessionId: 'one', messageId: 'change', quote: '改为六千元' },
  history: [{
    updatedAt: 10,
    body: '预算五千元',
    description: '图纸预算',
    source: { sessionId: 'one', messageId: 'initial', quote: '预算五千元' },
  }],
}

function session(messages: ChatHistoryItem[], sessionId = 'one'): MemoryChatSession {
  return { sessionId, messages, persona: 'card', task: false }
}

const source: ChatHistoryItem = { id: 'initial', role: 'user', content: '图纸周六交，预算五千元。' }
const correction: ChatHistoryItem = { id: 'change', role: 'user', content: '改为六千元' }
const note: ChatHistoryItem = { id: 'note', role: 'assistant', content: '图纸费用上限 5,000 元', slices: [], tool_results: [] }

describe('memory redaction', () => {
  it('removes the approved fact from all source versions while preserving the date and independent copies', () => {
    const input = session([source, correction, note])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.targets).toHaveLength(2)
    expect(plan.candidates).toHaveLength(1)
    const [change] = plan.apply([])
    expect(change.after[0].content).toBe('图纸周六交，[…]。')
    expect(change.after[1].content).toBe('[…]')
    expect(change.after[2]).toBe(note)
    expect(change.before[0].content).toBe('图纸周六交，预算五千元。')
    expect(plan.apply([plan.candidates[0].key])[0].after[2].content).toBe('[…]')
    expect(isMemoryCandidate('A separate project costs 5,000.', current)).toBe(false)
  })

  it('requires an exact owner selection for an ambiguous source and rejects invalid boundaries', () => {
    const entry = { ...current, source: { sessionId: 'one', messageId: 'mixed', quote: '📁图纸周六交，预算五千元' } }
    const input = session([{ id: 'mixed', role: 'user', content: entry.source.quote }])
    const plan = planMemoryRedactions(entry, [input], false)
    const [target] = plan.targets
    expect(target.manual).toBe(true)
    const end = target.text.length
    const apply = (start: number) => plan.apply([], { [target.key]: { start, end } })
    expect(() => plan.apply([])).toThrow(RangeError)
    expect(() => apply(0)).toThrow(RangeError)
    expect(() => apply(1)).toThrow(RangeError)
    expect(() => apply(end)).toThrow(RangeError)
    expect(apply(target.text.indexOf('预算'))[0].after[0].content).toBe('📁图纸周六交，[…]')
    expect(maskMemoryMessages(input.messages, input, [entry])[0].content).toBe('[…]')
  })

  it('isolates roles and tasks, making wider hits optional even when an ID is reused', () => {
    const foreign = { ...session([source]), persona: 'different' }
    const task = { ...session([note], 'task'), task: true }
    expect(planMemoryRedactions(current, [foreign, task], false).candidates).toEqual([])
    const plan = planMemoryRedactions(current, [foreign, task], true)
    expect(plan.targets).toEqual([])
    expect(plan.candidates).toHaveLength(2)
    expect(plan.apply([])).toEqual([])
    expect(maskMemoryMessages(foreign.messages, foreign, [current])).toBe(foreign.messages)
    expect(maskMemoryMessages(task.messages, task, [current])).toBe(task.messages)
    const reassigned = { ...session([source]), task: true }
    expect(planMemoryRedactions(current, [reassigned], false).targets).toEqual([])
    const taskFact = { ...current, source: { ...current.source!, task: true }, history: [] }
    expect(planMemoryRedactions(taskFact, [session([correction])], false).targets).toEqual([])
  })

  it('clears exact general receipts across cards without widening the search for similar prose', () => {
    const general = { ...current, persona: undefined, history: [], source: undefined }
    const receipt: ChatHistoryItem = { role: 'tool', tool_call_id: 'read', content: 'budget (general): 预算六千元' }
    const input = { ...session([receipt, note], 'two'), persona: 'another' }
    const plan = planMemoryRedactions(general, [input], false)
    expect(plan.targets).toHaveLength(1)
    expect(plan.candidates).toEqual([])
    expect(plan.applyExact()[0].after[0].content).toBe('budget (general): […]')
    expect(plan.applyExact()[0].after[1]).toBe(note)
    expect(planMemoryRedactions(general, [input], true).candidates).toHaveLength(1)
  })

  it('ignores common words and an amount shared by unrelated subjects', () => {
    const fact = { ...current, description: 'The drawing estimate', body: 'Your budget for the drawings was 5000.', history: [] }
    expect(isMemoryCandidate('The estimate includes materials.', fact)).toBe(true)
    expect(isMemoryCandidate('The shop has 5000 parts for your order.', fact)).toBe(false)
    const output = session([{ ...note, content: 'The estimate includes materials.' }, { ...note, content: 'The estimate is 5,000.' }])
    const masked = maskMemoryMessages(output.messages, output, [fact])
    expect(masked[0]).toBe(output.messages[0])
    expect(masked[1].content).toBe('[…]')
  })

  it('keeps a single paraphrase removable and asks for the fragment when the bound turn mixes facts', () => {
    const fact = { ...current, source: { sessionId: 'one', messageId: 'change' } }
    const single = session([{ ...correction, content: '费用调整为六千' }])
    expect(planMemoryRedactions(fact, [single], false).apply([])[0].after[0].content).toBe('[…]')
    const mixed = session([{ ...correction, content: '周六交，费用调整为六千' }])
    const plan = planMemoryRedactions(fact, [mixed], false)
    expect(plan.targets[0].manual).toBe(true)
    expect(() => plan.apply([])).toThrow(RangeError)
  })

  it('applies only exact linked targets on remote removal and leaves mixed sources for local review', () => {
    const entry = { ...current, source: { sessionId: 'one', messageId: 'mixed' } }
    const mixed: ChatHistoryItem = { id: 'mixed', role: 'user', content: '周六交，费用调整为六千' }
    const plan = planMemoryRedactions(entry, [session([source, mixed, note])], false)
    const [changes] = plan.applyExact()
    expect(changes.after[0].content).toBe('图纸周六交，[…]。')
    expect(changes.after[1]).toBe(mixed)
    expect(changes.after[2]).toBe(note)
    expect(() => plan.apply([])).toThrow(RangeError)
    expect(planMemoryRedactions(entry, [session([mixed, note])], false).applyExact()).toEqual([])
  })

  it('requires a manual selection for a pending source and never proposes another candidate from it', () => {
    const entry: MemoryEntry = { ...current, erasurePending: true, history: [] }
    const input = session([correction, note])
    const plan = planMemoryRedactions(entry, [input], true)
    expect(plan.targets).toHaveLength(1)
    expect(plan.targets[0].source).toEqual(current.source)
    expect(plan.targets[0].manual).toBe(true)
    expect(plan.targets[0].range).toBeUndefined()
    expect(plan.candidates).toEqual([])
    expect(isMemoryCandidate(current.body, entry)).toBe(false)
    expect(plan.applyExact()).toEqual([])
    expect(maskMemoryMessages(input.messages, input, [entry])[0].content).toBe('[…]')
  })

  it('distinguishes a direct tool receipt from identical optional text in the same reply', () => {
    const message: ChatHistoryItem = {
      ...note,
      content: current.body,
      tool_results: [{ id: 'read', result: JSON.stringify({ ...current, history: undefined, source: undefined }) }],
    }
    const plan = planMemoryRedactions(current, [session([message])], false)
    expect(plan.candidates).toHaveLength(1)
    const [reply] = plan.apply([])[0].after
    expect(reply.content).toBe(current.body)
    expect(reply.role === 'assistant' && reply.tool_results[0].result).not.toContain('六千')
    const [selected] = plan.apply([plan.candidates[0].key])[0].after
    expect(JSON.stringify(selected)).not.toContain('六千')
  })

  it('preserves JSON and neighboring calls in slices, replay history and native requests', () => {
    const args = JSON.stringify({ entries: [
      { id: null, description: '图纸预算', body: '预算五千元' },
      { id: 'other', description: '图纸交期', body: '周六交' },
    ] })
    const receipt = 'budget (yours): 预算五千元\nmore details\nother (yours): 周六交'
    const name = 'builtIn_writeMemory'
    const message: ChatHistoryItem = {
      id: 'a',
      role: 'assistant',
      content: 'OK',
      slices: [{ type: 'tool-call', toolCall: { toolCallId: 'call', toolCallType: 'function', toolName: name, args } }],
      tool_results: [{ id: 'read', result: receipt }],
      providerTranscript: [{ role: 'tool', content: receipt, tool_call_id: 'read' }],
      generationTranscript: {
        id: 'turn',
        type: 'assistant',
        status: 'completed',
        rounds: [{
          id: 'round',
          content: [{ type: 'tool', invocationId: 'invoke' }],
          projectionIssues: [],
          toolInvocations: [{ id: 'invoke', callId: 'call', name, arguments: args, execution: {
            status: 'succeeded',
            output: [{ type: 'text', text: 'Saved.' }],
          } }],
        }],
      },
    }
    const plan = planMemoryRedactions(current, [session([message])], false)
    const [redacted] = plan.apply([])[0].after
    expect(JSON.stringify(redacted)).not.toContain('五千')
    expect(JSON.stringify(redacted)).not.toContain('more details')
    expect(redacted.role).toBe('assistant')
    if (redacted.role !== 'assistant')
      throw new Error('Unexpected message role.')
    expect(redacted.providerTranscript?.[0].content).toBe('budget (yours): […]\nother (yours): 周六交')
    const invocation = redacted.generationTranscript!.rounds[0].toolInvocations[0]
    expect(invocation.callId).toBe('call')
    expect(JSON.parse(invocation.arguments)).toEqual({ entries: [
      { id: null, description: '[…]', body: '[…]' },
      { id: 'other', description: '图纸交期', body: '周六交' },
    ] })
  })

  it('masks paused sources and receipts only in outgoing projections', () => {
    const input = session([source, note, { role: 'tool', tool_call_id: 'read', content: JSON.stringify({
      id: 'budget',
      revision: 1,
      quote: '预算五千元',
      body: '预算五千元',
    }) }])
    const result = maskMemoryMessages(input.messages, input, [current])
    expect(JSON.stringify(result)).not.toContain('五千')
    expect(JSON.stringify(result)).not.toContain('5,000')
    expect(result[0].content).toBe('图纸周六交，[…]。')
    expect(input.messages[0].content).toBe('图纸周六交，预算五千元。')
    expect(maskMemoryMessages(input.messages, input, [])).toBe(input.messages)
  })
})

import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { MemoryEntry } from '../../types/memory'
import type { MemoryChatSession } from './index'

import { describe, expect, it } from 'vitest'

import { isMemoryCandidate, maskMemoryMessages, memorySourceQuote, pendingErasure, planMemoryRedactions } from './index'

const current: MemoryEntry = {
  id: 'budget',
  persona: 'card',
  updatedAt: 20,
  body: '预算六千元',
  description: '图纸预算',
  source: { sessionId: 'one', messageId: 'change', quote: '预算六千元' },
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
const correction: ChatHistoryItem = { id: 'change', role: 'user', content: '预算六千元' }
const note: ChatHistoryItem = { id: 'note', role: 'assistant', content: '图纸费用上限 5,000 元', slices: [], tool_results: [] }

describe('memory redaction', () => {
  it('accepts only a unique literal body as a new source quote', () => {
    expect(memorySourceQuote('图纸周六交 预算五千元', '预算五千元')).toBe('预算五千元')
    expect(memorySourceQuote('预算五千元、交期周六', '预算五千元、交期周六')).toBeUndefined()
    expect(memorySourceQuote('图纸周六交 预算五千元', '图纸周六交 预算五千元')).toBeUndefined()
    expect(memorySourceQuote('改为六千元', '预算六千元')).toBeUndefined()
    expect(memorySourceQuote('图纸周六交', '六')).toBeUndefined()
    expect(memorySourceQuote('预算五千元或预算五千元', '预算五千元')).toBeUndefined()
    expect(memorySourceQuote('budget 50000', 'budget 5000')).toBeUndefined()
  })

  it.each([
    ['预算五千元、交期周六', '预算是五千元', undefined],
    ['图纸周六交 预算五千元', '预算是五千元', '图纸周六交 预算五千元'],
    ['周六交图纸预算五千元', '预算是五千元', undefined],
    ['预算五千元', '预算五千元', '预算四千元'],
    ['改为六千元', '预算六千元', '改为六千元'],
    ['六', '六', '六'],
    ['预算五千元或预算五千元', '预算五千元', '预算五千元'],
  ])('requires confirmation for uncertain text %s', (content, body, quote) => {
    const entry = { ...current, body, source: { sessionId: 'one', messageId: 'initial', quote }, history: [] }
    const plan = planMemoryRedactions(entry, [session([{ ...source, content }])], false)
    expect(plan.targets[0].manual).toBe(true)
    expect(plan.applyExact()).toEqual([])
    expect(() => plan.apply([])).toThrow(RangeError)
  })

  it('keeps independent card text separate from the source and checks media copies', () => {
    const cards = [{ id: 'part', kind: 'summary', text: '周六交图纸' }]
    const input = session([{ ...source, cards, audioTranscripts: ['预算五千元', '周六交'], imageDescriptions: [{ imageIndex: 0, description: '预算五千元' }] }])
    const plan = planMemoryRedactions(current, [input], false)
    const [edited] = plan.applyExact()[0].after
    expect(edited.cards).toEqual(cards)
    expect(JSON.stringify(edited)).not.toContain('五千')
    const [masked] = maskMemoryMessages(input.messages, input, [current])
    expect(masked.cards).toEqual(cards)
    expect(masked.audioTranscripts).toEqual(['[…]', '周六交'])
    expect(masked.imageDescriptions?.[0].description).toBe('[…]')
  })

  it('replaces masked native media with redacted text and reindexes only the projected caches', () => {
    const audio = { type: 'input_audio', input_audio: { data: 'private-audio', format: 'wav' } } as const
    const image = { type: 'image_url', image_url: { url: 'https://example.com/private.png' } } as const
    const otherAudio = { type: 'input_audio', input_audio: { data: 'public-audio', format: 'wav' } } as const
    const otherImage = { type: 'image_url', image_url: { url: 'https://example.com/public.png' } } as const
    const input = session([{
      ...source,
      content: [{ type: 'text', text: '预算五千元' }, image, audio, otherAudio, otherImage],
      audioTranscripts: ['周六交，预算五千元', '明天见'],
      imageDescriptions: [{ imageIndex: 1, description: '周六交' }, { imageIndex: 0, description: '预算五千元' }],
    }])
    const [edited] = planMemoryRedactions(current, [input], false).applyExact()
    for (const [projected] of [maskMemoryMessages(input.messages, input, [current]), maskMemoryMessages(edited.after, input, [])]) {
      expect(projected.content).toEqual([
        { type: 'text', text: '[…]' },
        { type: 'text', text: '[…]' },
        { type: 'text', text: '周六交，[…]' },
        otherAudio,
        otherImage,
      ])
      expect(projected.audioTranscripts).toEqual(['明天见'])
      expect(projected.imageDescriptions).toEqual([{ imageIndex: 0, description: '周六交' }])
    }
    expect(JSON.stringify(input.messages)).toContain('private-audio')
    expect(JSON.stringify(edited.after)).toContain('private.png')
  })

  it('keeps media out of pending source turns even without a transcript or cached description', () => {
    const entry: MemoryEntry = { ...current, description: '', body: '', history: [], source: { sessionId: 'one', messageId: 'initial' }, erasurePending: true }
    const input = session([{
      ...source,
      content: [
        { type: 'image_url', image_url: { url: 'https://example.com/private.png' } },
        { type: 'input_audio', input_audio: { data: 'private-audio', format: 'wav' } },
        { type: 'input_audio', input_audio: { data: 'pending-audio', format: 'wav' } },
      ],
      audioTranscripts: ['预算五千元'],
    }, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/public.png' } }] }])
    const projected = maskMemoryMessages(input.messages, input, [entry])
    expect(JSON.stringify(projected[0])).not.toMatch(/private|pending-audio|五千/u)
    expect(projected[1]).toBe(input.messages[1])
    const paused = maskMemoryMessages(input.messages, input, [{ ...current, disabled: true }])
    expect(JSON.stringify(paused[0])).not.toMatch(/private|pending-audio|五千/u)
    expect(paused[1]).toBe(input.messages[1])
    const uncached = { ...input.messages[0], audioTranscripts: undefined }
    expect(JSON.stringify(maskMemoryMessages([uncached], input, [current]))).not.toContain('private')
  })

  it('keeps gaps when an earlier recording has no transcript yet', () => {
    const audioTranscripts = ['预算五千元']
    audioTranscripts[2] = '明天见'
    const input = session([{
      role: 'user',
      content: [
        { type: 'input_audio', input_audio: { data: 'private-audio', format: 'wav' } },
        { type: 'input_audio', input_audio: { data: 'pending-audio', format: 'wav' } },
        { type: 'input_audio', input_audio: { data: 'public-audio', format: 'wav' } },
      ],
      audioTranscripts,
    }])
    const [projected] = maskMemoryMessages(input.messages, input, [current])
    expect(projected.audioTranscripts?.[0]).toBeUndefined()
    expect(projected.audioTranscripts?.[1]).toBe('明天见')
  })

  it('checks the remaining paraphrase after masking the title of a note', () => {
    const input = session([{ ...note, content: '图纸预算：图纸费用上限 5,000 元' }])
    expect(maskMemoryMessages(input.messages, input, [current])[0].content).toBe('[…]')
  })

  it('preserves unselected new entries in every replay of a batch write', () => {
    const other = { id: null, description: '展览经费', body: '展览预算五千元' }
    const args = JSON.stringify({ entries: [{ id: null, description: '图纸预算', body: '预算五千元' }, other] })
    const name = 'builtIn_writeMemory'
    const tool = { id: 'write', type: 'function', function: { name, arguments: args } } as const
    const message: ChatHistoryItem = {
      ...note,
      content: 'OK',
      tool_calls: [tool],
      providerTranscript: [{ role: 'assistant', tool_calls: [tool] }],
      slices: [{ type: 'tool-call', toolCall: { toolCallId: 'write', toolCallType: 'function', toolName: name, args } }],
      generationTranscript: {
        id: 'turn',
        type: 'assistant',
        status: 'completed',
        rounds: [{
          id: 'round',
          content: [{ type: 'tool', invocationId: 'invoke' }],
          projectionIssues: [],
          modelDecisions: [{ id: 'invoke', callId: 'write', name, arguments: args }],
          toolInvocations: [{ id: 'invoke', callId: 'write', name, arguments: args, execution: { status: 'pending' } }],
        }],
      },
    }
    const plan = planMemoryRedactions(current, [session([message])], false)
    const expected = JSON.stringify({ entries: [{ id: null, description: '[…]', body: '[…]' }, other] })
    for (const change of [plan.applyExact()[0], plan.apply([])[0]]) {
      const [reply] = change.after
      if (reply.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(reply.tool_calls?.[0].function.arguments).toBe(expected)
      expect(reply.providerTranscript?.[0]).toMatchObject({ tool_calls: [{ function: { arguments: expected } }] })
      expect(reply.slices[0]).toMatchObject({ toolCall: { args: expected } })
      expect(reply.generationTranscript?.rounds[0].modelDecisions?.[0].arguments).toBe(expected)
      expect(reply.generationTranscript?.rounds[0].toolInvocations[0].arguments).toBe(expected)
    }
  })

  it('projects queries, questions and approval rows without changing tool IDs or other rows', () => {
    const query = JSON.stringify({ query: current.body, afterId: 'cursor' })
    const questions = [{ header: current.body, question: `确认${current.body}？`, options: [{ label: current.body }, { label: '周六交' }] }]
    const receipt = JSON.stringify({ request: { kind: 'memory-change', units: [{ rows: [
      { text: current.description, body: current.body, before: ['预算五千元', '周六交'] },
      { text: '周六交' },
    ] }] } })
    const message: ChatHistoryItem = {
      ...note,
      content: 'OK',
      tool_calls: [{ id: 'search', type: 'function', function: { name: 'builtIn_searchMemory', arguments: query } }],
      slices: [
        { type: 'choices', questions },
        { type: 'tool-call', toolCall: { toolCallId: 'ask', toolCallType: 'function', toolName: 'builtIn_askQuestions', args: JSON.stringify({ questions }) } },
      ],
      tool_results: [{ id: 'change', result: receipt }],
      providerTranscript: [{ role: 'tool', tool_call_id: 'change', content: receipt }],
    }
    const input = session([message])
    const plan = planMemoryRedactions(current, [input], false)
    for (const output of [plan.applyExact()[0].after, maskMemoryMessages(input.messages, input, [current])]) {
      expect(JSON.stringify(output)).not.toMatch(/五千|六千|图纸预算/u)
      const [edited] = output
      if (edited.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(edited.tool_calls?.[0].id).toBe('search')
      expect(JSON.parse(edited.tool_calls![0].function.arguments)).toEqual({ query: '[…]', afterId: 'cursor' })
      expect(edited.providerTranscript?.[0]).toMatchObject({ tool_call_id: 'change', content: edited.tool_results[0].result })
      expect(JSON.parse(String(edited.tool_results[0].result)).request.units[0].rows).toEqual([
        { text: '[…]', body: '[…]', before: ['[…]', '周六交'] },
        { text: '周六交' },
      ])
    }
    expect(JSON.stringify(input.messages)).toContain('预算五千元')
  })

  it('finds the preceding correction and merged receipts in both formats', () => {
    const entry = { ...current, requestSource: { sessionId: 'one', messageId: 'request', quote: current.body }, mergedIds: ['old'] }
    const input = session([
      { role: 'user', id: 'request', content: '请改成预算六千元' },
      { role: 'tool', tool_call_id: 'read', content: 'old (yours): old details' },
      { role: 'tool', tool_call_id: 'search', content: JSON.stringify({ entries: [{ id: 'old', description: 'old details' }, { id: 'other', description: 'keep' }] }) },
    ])
    const plan = planMemoryRedactions(entry, [input], false)
    for (const output of [plan.applyExact()[0].after, maskMemoryMessages(input.messages, input, [entry])]) {
      expect(output[0].content).toBe('请改成[…]')
      expect(output[1].content).toBe('old (yours): […]')
      expect(JSON.parse(String(output[2].content)).entries).toEqual([{ id: 'old', description: '[…]' }, { id: 'other', description: 'keep' }])
    }
  })

  it('applies multiple selections against the original offsets of one message', () => {
    const other = { ...current, id: 'date', body: '周六交', history: [], source: { sessionId: 'one', messageId: 'initial', quote: '周六交' } }
    const plan = planMemoryRedactions(current, [session([source])], false, [other])
    expect(plan.apply([])[0].after[0].content).toBe('图纸[…]，[…]。')
  })

  it('deduplicates identical fragments and rejects conflicting owner selections', () => {
    const same = { ...current, id: 'also-budget' }
    const duplicate = planMemoryRedactions(current, [session([source])], false, [same])
    expect(duplicate.targets).toHaveLength(1)
    expect(duplicate.applyExact()[0].after[0].content).toBe('图纸周六交，[…]。')

    const other = { ...current, id: 'date', body: '交期是周六', source: { sessionId: 'one', messageId: 'initial' }, history: [] }
    const plan = planMemoryRedactions(current, [session([source])], false, [other])
    const manual = plan.targets.find(item => item.manual)!
    expect(() => plan.apply([], { [manual.key]: { start: 2, end: 9 } })).toThrow(RangeError)
    expect(plan.apply([], { [manual.key]: { start: 2, end: 5 } })[0].after[0].content).toBe('图纸[…]，[…]。')
  })

  it('preserves the neighboring text part and leaves repeated parts for the owner', () => {
    const budget = { type: 'text', text: '预算五千元' } as const
    const due = { type: 'text', text: '周六交图纸' } as const
    const input = session([{ ...source, content: [due, budget] }])
    const plan = planMemoryRedactions(current, [input], false)
    const expected = [due, { ...budget, text: '[…]' }]
    expect(plan.applyExact()[0].after[0].content).toEqual(expected)
    expect(maskMemoryMessages(input.messages, input, [current])[0].content).toEqual(expected)
    const repeated = planMemoryRedactions(current, [session([{ ...source, content: [budget, budget] }])], false)
    expect(repeated.applyExact()).toEqual([])
    const pending = pendingErasure(current, repeated)!
    expect(pending).toMatchObject({ body: '', description: '', disabled: true, erasurePending: true, history: [], source: { sessionId: 'one', messageId: 'initial' } })
    expect(pending.source?.quote).toBeUndefined()
    const unresolved = session([{ ...source, content: [budget, budget] }])
    expect(JSON.stringify(maskMemoryMessages(unresolved.messages, unresolved, [pending]))).not.toContain(budget.text)
    expect(planMemoryRedactions(pending, [unresolved], false).candidates).toHaveLength(2)
    const [first] = repeated.candidates
    expect(repeated.apply([first.key], { [first.key]: { start: 0, end: first.text.length } })[0].after[0].content)
      .toEqual([{ ...budget, text: '[…]' }, budget])
  })

  it('masks short queries but requires a selection for deletion and leaves the cursor intact', () => {
    const args = JSON.stringify({ query: '五千', afterId: 'cursor', call_summary: '查看预算五千元' })
    const input = session([{ ...note, content: 'OK', tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'builtIn_searchMemory', arguments: args } }] }])
    const plan = planMemoryRedactions(current, [input], false)
    const [query] = plan.candidates
    expect(query.manual).toBe(true)
    expect(JSON.stringify(plan.applyExact()[0].after)).toContain('五千')
    const selected = plan.apply([query.key], { [query.key]: { start: 0, end: query.text.length } })[0].after
    for (const [edited] of [selected, maskMemoryMessages(input.messages, input, [current])]) {
      if (edited.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(JSON.parse(edited.tool_calls![0].function.arguments)).toEqual({ query: '[…]', afterId: 'cursor', call_summary: '查看[…]' })
    }
  })

  it('reviews text in custom structured results without editing protocol fields or unrelated values', () => {
    const content = JSON.stringify({ structuredContent: {
      callId: current.body,
      report: { detail: '预算六千元，周六交', amount: 6000 },
      status: 'done',
    } })
    const input = session([{ role: 'tool', tool_call_id: 'report', content }])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.applyExact()).toEqual([])
    expect(plan.candidates).toHaveLength(1)
    const selected = plan.apply([plan.candidates[0].key])[0].after
    for (const [edited] of [selected, maskMemoryMessages(input.messages, input, [current])]) {
      expect(JSON.parse(String(edited.content)).structuredContent).toEqual({
        callId: current.body,
        report: { detail: '[…]，周六交', amount: 6000 },
        status: 'done',
      })
    }
  })

  it('keeps unrelated report IDs and malformed change lists from authorizing a deletion', () => {
    const report = { id: current.id, description: '交稿日期', body: '周六交稿' }
    const changes = [{ ids: [current.id, null], description: '周六交稿', body: current.body }]
    const details = { report, changes, ledger: { entries: [report] } }
    const content = JSON.stringify(details)
    const input = session([
      { role: 'tool', tool_call_id: 'report', content },
      { role: 'tool', tool_call_id: 'details', content: JSON.stringify(report, null, 2) },
    ])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.targets).toEqual([])
    expect(plan.applyExact()).toEqual([])
    expect(plan.candidates.map(item => item.text)).toEqual([current.body])
    const selected = plan.apply([plan.candidates[0].key])[0].after
    const masked = maskMemoryMessages(input.messages, input, [current])
    for (const messages of [selected, masked]) {
      expect(JSON.parse(String(messages[0].content))).toEqual({ ...details, changes: [{ ...changes[0], body: '[…]' }] })
      expect(messages[1]).toBe(input.messages[1])
    }
    expect(input.messages[0].content).toBe(content)
  })

  it('redacts change arguments only when all IDs belong to the erased memory', () => {
    const own = { action: 'merge', ids: [current.id, 'old'], description: '旧报价', body: '仅供参考' }
    const mixed = { ...own, ids: [current.id, 'other'] }
    const args = JSON.stringify({ changes: [own, mixed] })
    const input = session([{
      ...note,
      content: 'OK',
      tool_calls: [{ id: 'change', type: 'function', function: { name: 'builtIn_changeGeneralMemory', arguments: args } }],
    }])
    const entry = { ...current, persona: undefined, mergedIds: ['old'] }
    const [changed] = planMemoryRedactions(entry, [input], false).applyExact()
    const expected = JSON.stringify({ changes: [{ ...own, description: '[…]', body: '[…]' }, mixed] })
    for (const [message] of [changed.after, maskMemoryMessages(input.messages, input, [entry])]) {
      expect(message).toMatchObject({ tool_calls: [{ id: 'change', function: { arguments: expected } }] })
    }
  })

  it('uses the call identity before treating a report as a memory receipt', () => {
    const args = JSON.stringify({ entries: [{ id: current.id, description: 'Unrelated report' }] })
    const result = 'budget (yours): Unrelated report'
    const call = { id: 'report', type: 'function', function: { name: 'report', arguments: args } } as const
    const message: ChatHistoryItem = {
      ...note,
      content: 'OK',
      tool_calls: [call],
      tool_results: [{ id: 'report', result: args }, { id: 'read', result: args }],
      slices: [
        { type: 'tool-call', toolCall: { toolCallId: 'report', toolName: 'report', toolCallType: 'function', args } },
        { type: 'tool-call-result', id: 'report', result },
        { type: 'tool-call', toolCall: { toolCallId: 'read', toolName: 'builtIn_searchMemory', toolCallType: 'function', args: '{}' } },
      ],
      providerTranscript: [{ role: 'assistant', tool_calls: [call] }, { role: 'tool', tool_call_id: 'report', content: args }],
      generationTranscript: {
        id: 'turn',
        type: 'assistant',
        status: 'completed',
        rounds: [{
          id: 'round',
          content: [{ type: 'tool', invocationId: 'invoke' }],
          projectionIssues: [],
          modelDecisions: [{ id: 'invoke', callId: 'report', name: 'report', arguments: args }],
          toolInvocations: [{
            id: 'invoke',
            callId: 'report',
            name: 'report',
            arguments: args,
            execution: { status: 'succeeded', output: [{ type: 'text', text: result }] },
          }],
        }],
      },
    }
    const input = session([message])
    const [changed] = planMemoryRedactions(current, [input], false).applyExact()
    for (const [projected] of [changed.after, maskMemoryMessages(input.messages, input, [current])]) {
      expect(projected).toEqual({
        ...message,
        tool_results: [{ id: 'report', result: args }, { id: 'read', result: args.replace('Unrelated report', '[…]') }],
      })
    }
  })

  it('keeps only reviewed text when a card can render the original fact from its program or state', () => {
    const text = '预算六千元，周六交图纸'
    const other = { type: 'part', id: 'other', kind: 'board', text: '周五开会', data: {}, state: { move: 2 } } as const
    const input = session([{
      ...note,
      content: 'OK',
      slices: [
        { type: 'card', program: 'Text("预算六千元")', text },
        { type: 'part', id: 'estimate', kind: 'card', data: { text }, state: { text }, text },
        other,
      ],
    }])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.candidates).toHaveLength(1)
    expect(plan.applyExact()).toEqual([])
    expect(plan.apply([])).toEqual([])
    const [changed] = plan.apply([plan.candidates[0].key])
    const fallback = { type: 'text', text: '[…]，周六交图纸' }
    for (const [projected] of [changed.after, maskMemoryMessages(input.messages, input, [current])]) {
      if (projected.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(projected.slices).toEqual([fallback, fallback, other])
      expect(projected.slices[2]).toBe(other)
      expect(JSON.stringify(projected)).not.toContain(current.body)
    }
    expect(input.messages[0]).toMatchObject({ slices: [{ type: 'card' }, { type: 'part', state: { text } }, other] })
  })

  it('projects a Spark reaction and its display slice together without rewriting the event identity', () => {
    const proactive = { turnId: 'spark:notify-test', source: 'spark:notify' }
    const text = '预算六千元，周六交图纸'
    const input = session([{ ...note, content: text, slices: [{ type: 'text', text }], proactive }])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.applyExact()).toEqual([])
    expect(plan.candidates).toHaveLength(1)
    const [selected] = plan.apply([plan.candidates[0].key])[0].after
    const [masked] = maskMemoryMessages(input.messages, input, [current])
    for (const message of [selected, masked]) {
      expect(message).toMatchObject({ content: '[…]，周六交图纸', slices: [{ type: 'text', text: '[…]，周六交图纸' }], proactive })
    }
    expect(input.messages[0].content).toBe(text)
  })

  it('scopes standalone tool results to the preceding assistant turn', () => {
    const content = 'budget (yours): unrelated detail'
    const tool: ChatHistoryItem = { role: 'tool', tool_call_id: 'lookup', content }
    const input = session([
      {
        ...note,
        content: 'OK',
        tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'report', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'another', content: 'OK' },
      tool,
      { role: 'user', content: 'Go on' },
      {
        ...note,
        content: 'OK',
        tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'builtIn_readMemory', arguments: '{}' } }],
      },
      { ...tool },
    ])
    const [changed] = planMemoryRedactions(current, [input], false).applyExact()
    for (const messages of [changed.after, maskMemoryMessages(input.messages, input, [current])]) {
      expect(messages[2]).toBe(tool)
      expect(messages[5].content).toBe('budget (yours): […]')
    }
  })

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

  it('requires the complete description and body of a general memory on another card', () => {
    const general = { ...current, persona: undefined, history: [], source: undefined }
    const rows = [
      { text: general.description, body: general.body },
      { text: general.description, body: '另一项预算' },
      { text: '另一项预算', body: general.body },
    ]
    const content = JSON.stringify({ request: { kind: 'memory-share', units: [{ rows }] } })
    const input = { ...session([{ role: 'tool', tool_call_id: 'share', content }]), persona: 'another' }
    const plan = planMemoryRedactions(general, [input], false)
    expect(plan.targets).toHaveLength(2)
    expect(plan.candidates).toEqual([])
    expect(JSON.parse(String(plan.applyExact()[0].after[0].content)).request.units[0].rows).toEqual([
      { text: '[…]', body: '[…]' },
      rows[1],
      rows[2],
    ])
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
    const paraphrase = planMemoryRedactions(fact, [single], false)
    const [item] = paraphrase.targets
    expect(paraphrase.applyExact()).toEqual([])
    expect(item.allowWhole).toBe(true)
    expect(paraphrase.apply([], { [item.key]: { start: 0, end: item.text.length } })[0].after[0].content).toBe('[…]')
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

  it.each(['chat-completions', 'responses', 'messages'] as const)('checks text found only in native %s reasoning and keeps unrelated rounds', (protocol) => {
    const turn = (text: string) => ({
      id: text === 'OK' ? 'other' : 'sensitive',
      content: [],
      toolInvocations: [],
      projectionIssues: [],
      continuation: {
        protocol,
        version: 2 as const,
        scope: 'owner',
        data: [{ role: 'assistant' as const, content: [{ type: 'reasoning' as const, content: [{ type: 'text' as const, text }] }] }],
      },
    })
    const rounds = [turn(current.body), turn('OK')]
    const message: ChatHistoryItem = {
      ...note,
      content: 'OK',
      generationTranscript: { id: 'turn', type: 'assistant', status: 'completed', rounds },
    }
    const input = session([message])
    const plan = planMemoryRedactions(current, [input], false)
    expect(plan.candidates.map(item => item.text)).toEqual([current.body])
    expect(plan.applyExact()).toEqual([])
    expect(plan.apply([])).toEqual([])
    const [changed] = plan.apply([plan.candidates[0].key])
    for (const [projected] of [changed.after, maskMemoryMessages(input.messages, input, [current])]) {
      if (projected.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(projected.generationTranscript?.rounds[0].continuation).toBeUndefined()
      expect(projected.generationTranscript?.rounds[1].continuation).toBe(rounds[1].continuation)
      expect(projected.content).toBe('OK')
    }
    expect(JSON.stringify(input.messages)).toContain(current.body)
  })

  it.each(['chat-completions', 'responses', 'messages'] as const)('masks tool receipts and drops stale %s continuations without changing the original', (protocol) => {
    const receipt = 'budget (yours): 预算五千元'
    const message: ChatHistoryItem = {
      ...note,
      content: 'OK',
      tool_results: [{ id: 'read', result: receipt }],
      generationTranscript: {
        id: 'turn',
        type: 'assistant',
        status: 'completed',
        rounds: [{
          id: 'round',
          content: [{ type: 'text', text: 'OK' }],
          toolInvocations: [],
          projectionIssues: [],
          continuation: { protocol, version: 2, scope: 'owner', data: [{ role: 'assistant', content: [{ type: 'text', text: receipt }] }] },
        }],
      },
    }
    const input = session([message])
    const [masked] = maskMemoryMessages(input.messages, input, [current])
    const [erased] = planMemoryRedactions(current, [input], false).applyExact()[0].after
    for (const projected of [masked, erased]) {
      if (projected.role !== 'assistant')
        throw new Error('Unexpected message role.')
      expect(projected.generationTranscript?.rounds[0].continuation).toBeUndefined()
      expect(JSON.stringify(projected)).not.toContain('五千元')
      expect(projected.tool_results[0].id).toBe('read')
    }
    expect(message.generationTranscript?.rounds[0].continuation?.protocol).toBe(protocol)
    expect(message.tool_results[0].result).toBe(receipt)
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

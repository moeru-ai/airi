import type { Conversation, GenerationRound } from '@proj-airi/core-agent'

import { describe, expect, it } from 'vitest'

import { projectApprovalHistory } from './approval-projection'

const settled = JSON.stringify({
  status: 'approved',
  note: 'The owner approved. Every entry is general now.',
  decision: { approved: true, items: [0] },
  request: { kind: 'memory-share', labels: { titleKey: 'k.title', approveKey: 'k.approve', rejectKey: 'k.reject' }, units: [{ rows: [{ text: 'The owner likes cats.', body: 'A long body that the model wrote itself.' }] }] },
  batch: 'share-call',
})
const reduced = JSON.stringify({ status: 'approved', note: 'The owner approved. Every entry is general now.', decision: { approved: true, items: [0] } })
const other = 'Saved memory "cat-id".'

function source(protocol: 'chat-completions' | 'responses'): Conversation {
  const round: GenerationRound = {
    id: 'run/0',
    content: [{ type: 'tool', invocationId: 'share' }, { type: 'tool', invocationId: 'write' }],
    projectionIssues: [],
    toolInvocations: [
      { id: 'share', callId: 'share-call', name: 'builtIn_shareMemory', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: settled }] } },
      { id: 'write', callId: 'write-call', name: 'builtIn_writeMemory', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: other }] } },
    ],
    continuation: protocol === 'chat-completions'
      ? { protocol, scope: 'same-scope', data: [
          { role: 'assistant', content: '', tool_calls: [{ id: 'share-call', type: 'function', function: { name: 'builtIn_shareMemory', arguments: '{}' } }, { id: 'write-call', type: 'function', function: { name: 'builtIn_writeMemory', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'share-call', content: settled },
          { role: 'tool', tool_call_id: 'write-call', content: other },
        ] }
      : { protocol, scope: 'same-scope', data: [
          { type: 'function_call', call_id: 'share-call', name: 'builtIn_shareMemory', arguments: '{}' },
          { type: 'function_call_output', call_id: 'share-call', output: settled },
          { type: 'function_call', call_id: 'write-call', name: 'builtIn_writeMemory', arguments: '{}' },
          { type: 'function_call_output', call_id: 'write-call', output: other },
        ] },
  }
  return { turns: [
    { type: 'user', id: 'ask', content: [{ type: 'text', text: 'Share it.' }] },
    { type: 'assistant', id: 'run', status: 'completed', rounds: [round] },
  ] }
}

describe('approval history projection', () => {
  it.each(['chat-completions', 'responses'] as const)('gives the model only the status, the note, and the decision in %s requests', (protocol) => {
    const conversation = source(protocol)
    const stored = structuredClone(conversation)
    const projected = projectApprovalHistory(conversation)

    const text = JSON.stringify(projected)
    expect(text).not.toContain('A long body that the model wrote itself.')
    expect(text).not.toContain('"batch"')
    expect(text).toContain(JSON.stringify(reduced))
    // Other results and the stored history stay as they are.
    expect(text).toContain(JSON.stringify(other))
    expect(conversation).toEqual(stored)
  })

  it('returns the same conversation when it holds no approval result', () => {
    const conversation: Conversation = { turns: [{ type: 'user', id: 'ask', content: [{ type: 'text', text: 'Hello.' }] }] }
    expect(projectApprovalHistory(conversation)).toBe(conversation)
  })
})

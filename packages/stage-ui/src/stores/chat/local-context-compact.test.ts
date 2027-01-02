import type { AssistantTurn, Conversation, UserTurn } from '@proj-airi/core-agent'

import { conversationToChatMessages, estimateContextTokenUsage } from '@proj-airi/core-agent'
import { describe, expect, it } from 'vitest'

import { compactLocalConversationForWindow } from './local-context-compact'

function makeToolTurn(index: number, payloadChars: number): AssistantTurn {
  const bigOutput = `{"dispatchOutcome":"response_received","content":[{"type":"text","text":"Executing step ${index}\\n${'A'.repeat(payloadChars)}"}],"structuredContent":{"status":"executed","evidenceId":"ev-${index}","backendResult":{"exitCode":0}}}`
  return {
    type: 'assistant',
    id: `asst-${index}`,
    status: 'completed',
    rounds: [
      {
        id: `round-${index}`,
        content: [{ type: 'text', text: `Step ${index} thinking text.` }, { type: 'tool', invocationId: `inv-${index}` }],
        toolInvocations: [
          {
            id: `inv-${index}`,
            callId: `call-${index}`,
            name: 'terminal_exec',
            arguments: JSON.stringify({ command: `echo step-${index}` }),
            execution: {
              status: 'succeeded',
              output: [{ type: 'text', text: bigOutput }],
            },
          },
        ],
        // Simulate raw SDK continuation that normally bypasses portable projection.
        continuation: {
          protocol: 'chat-completions',
          scope: 'local-scope',
          data: [
            { role: 'assistant', content: `Step ${index} thinking text.`, tool_calls: [{ id: `call-${index}`, type: 'function', function: { name: 'terminal_exec', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: `call-${index}`, content: bigOutput },
          ],
        },
        projectionIssues: [],
      },
    ],
  }
}

function makeUserTurn(index: number, text: string): UserTurn {
  return {
    type: 'user',
    id: `user-${index}`,
    content: [{ type: 'text', text }],
  }
}

describe('compactLocalConversationForWindow', () => {
  const estimate = (conv: Conversation) => estimateContextTokenUsage(
    conversationToChatMessages(conv, false, 'local-scope'),
    { model: 'gguf-q4-local', providerId: 'airi-open-local', contextWindowTokens: 16384, outputReserveTokens: 2048 },
  )

  it('folds older tool outputs beyond the recent window and clears continuation so projected wire messages shrink dramatically', () => {
    const turns = [
      { type: 'system' as const, id: 'sys-0', authority: 'system' as const, content: [{ type: 'text' as const, text: 'You are Iru.' }] },
      makeUserTurn(1, 'Open Slay the Spire 2 for me'),
      ...Array.from({ length: 10 }, (_, i) => makeToolTurn(i + 1, 3000)),
    ]
    const conv: Conversation = { turns }
    const before = estimate(conv).inputTokens

    const res = compactLocalConversationForWindow(conv, {
      contextWindowTokens: 16384,
      inputBudgetTokens: 14336,
      retainRecentToolRounds: 4,
      estimateTokens: estimate,
    })

    const after = estimate(res.conversation).inputTokens
    expect(res.foldedToolOutputs).toBe(6)
    expect(res.droppedTurns).toBe(0)
    expect(res.evictedSlices).toHaveLength(6)
    expect(res.evictedSlices[0]).toMatchObject({
      role: 'tool',
      toolName: 'terminal_exec',
      evidenceId: 'ev-1',
    })
    expect(res.evictedSlices[0].text.length).toBeLessThanOrEqual(1201)
    expect(after).toBeLessThan(before * 0.55)

    // Wire messages must reflect folded stubs for ev-1..ev-6 and keep ev-7..ev-10 intact.
    const wire = conversationToChatMessages(res.conversation, false, 'local-scope')
    const serialized = JSON.stringify(wire)
    expect(serialized).toContain('full in ev-1')
    expect(serialized).toContain('full in ev-6')
    expect(serialized).not.toContain('full in ev-10')
    // Original stored conversation must never be mutated.
    expect(conv.turns[2].type === 'assistant' && conv.turns[2].rounds[0].continuation).toBeDefined()
  })

  it('drops oldest turns under tight local window while keeping system prompt at index 0 and newest user/assistant turns', () => {
    const turns = [
      { type: 'system' as const, id: 'sys-0', authority: 'system' as const, content: [{ type: 'text' as const, text: 'You are Iru.' }] },
      ...Array.from({ length: 20 }, (_, i) => [
        makeUserTurn(i + 1, `Round ${i + 1} question: ${'question content '.repeat(60)}`),
        makeToolTurn(i + 1, 2000),
      ]).flat(),
    ]
    const conv: Conversation = { turns }

    const res = compactLocalConversationForWindow(conv, {
      contextWindowTokens: 4096,
      inputBudgetTokens: 3072,
      estimateTokens: estimate,
    })

    expect(res.droppedTurns).toBeGreaterThan(0)
    expect(res.evictedSlices.some(slice => slice.role === 'user' && slice.text.includes('Round 1 question'))).toBe(true)
    expect(res.evictedSlices.some(slice => slice.role === 'tool' && slice.evidenceId === 'ev-1')).toBe(true)
    const afterUsage = estimate(res.conversation)
    expect(afterUsage.inputTokens).toBeLessThanOrEqual(Math.floor(3072 * 0.82) + 80)

    const wire = conversationToChatMessages(res.conversation, false, 'local-scope')
    expect(wire[0].role).toBe('system')
    expect(String(wire[0].content)).toContain('You are Iru.')
    expect(String(wire[0].content)).toContain('Local context notice')
    // No mid-conversation system messages allowed for Qwen3.5 Jinja templates.
    expect(wire.slice(1).every(m => m.role !== 'system')).toBe(true)
    // Newest turn survives.
    expect(JSON.stringify(wire)).toContain('Round 20 question')
  })
})

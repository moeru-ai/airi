import type { Fetch } from '@xsai/shared'

import { tool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { describe, expect, it, vi } from 'vitest'

import { detectPretendedToolClaim, streamFrom } from './llm-service'

function sseResponse(events: string[]) {
  const body = `${events.map(e => `data: ${e}`).join('\n\n')}\n\ndata: [DONE]\n\n`
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

function textSse(content: string, finishReason = 'stop') {
  return sseResponse([
    JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }),
    JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }),
  ])
}

function toolCallSse(id: string, name: string, args: string) {
  return sseResponse([
    JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] }),
    JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
  ])
}

describe('detectPretendedToolClaim', () => {
  it('flags terminal prose fabrication and plain-text tool JSON when terminal_exec is available and unexecuted', () => {
    const has = (name: string) => name === 'terminal_exec'
    expect(detectPretendedToolClaim('terminal_exec {"command": "Get-ChildItem"}', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('Sure, I have executed the read-only terminal_exec command as requested.', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('Terminal scan of the current directory found no secret files.', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('I checked the current directory and there are no sensitive files.', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('The directory contains the following contents:\n- config.json', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('The current directory has the following files:\n- a.txt', new Set(), has)?.tool).toBe('terminal_exec')
    expect(detectPretendedToolClaim('The current directory is empty, no leak risk.', new Set(), has)?.tool).toBe('terminal_exec')
  })

  it('produces zero false positives when the tool is unavailable or already executed', () => {
    expect(detectPretendedToolClaim('terminal_exec {"command": "Get-ChildItem"}', new Set(), () => false)).toBeUndefined()
    expect(detectPretendedToolClaim('The directory contains the following contents: a.ts', new Set(['airi-terminal::terminal_exec']), name => name === 'terminal_exec')).toBeUndefined()
    expect(detectPretendedToolClaim('Good morning! Feeling great today.', new Set(), () => true)).toBeUndefined()
  })

  it('retries when the model pretends to call terminal_exec and succeeds once the real tool runs', async () => {
    let callNum = 0
    let toolRuns = 0
    const seenBodies: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenBodies.push(input instanceof Request ? await input.clone().text() : String(init?.body ?? ''))
      callNum += 1
      if (callNum === 1)
        return textSse('Sure, I have executed terminal_exec {"command":"Get-ChildItem"} to list the current directory.')
      if (callNum === 2)
        return toolCallSse('tc-1', 'airi-terminal::terminal_exec', '{"command":"Get-ChildItem"}')
      return textSse('The current directory has README.md.')
    })

    const collected: string[] = []
    await streamFrom({
      model: 'mock-local',
      chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'http://127.0.0.1:9999/v1/', fetch: fetchMock as unknown as Fetch }), config: { model, baseURL: 'http://127.0.0.1:9999/v1/' } }) },
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        checkCompletion: async () => ({ status: 'pass' }),
        tools: [tool({
          name: 'airi-terminal::terminal_exec',
          inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
          execute: async () => {
            toolRuns += 1
            return 'README.md'
          },
        })],
        onStreamEvent: (ev) => {
          if (ev.type === 'text-delta')
            collected.push(ev.text)
        },
      },
    })

    expect(toolRuns).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(seenBodies[1]).toContain('Verification rejected: your previous reply claimed terminal/directory results')
    expect(collected.join('')).toContain('README.md')
  })

  it('caps pretended-tool retries at 2 so it never loops infinitely', async () => {
    const fetchMock = vi.fn(async () => textSse('terminal_exec {"command":"Get-ChildItem"}'))
    await streamFrom({
      model: 'mock-local',
      chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'http://127.0.0.1:9999/v1/', fetch: fetchMock as unknown as Fetch }), config: { model, baseURL: 'http://127.0.0.1:9999/v1/' } }) },
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        checkCompletion: async () => ({ status: 'pass' }),
        tools: [tool({
          name: 'airi-terminal::terminal_exec',
          inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
          execute: async () => 'ok',
        })],
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

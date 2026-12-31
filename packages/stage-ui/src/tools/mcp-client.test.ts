import type { McpToolRuntime } from './mcp-client'

import { describe, expect, it, vi } from 'vitest'

import { McpToolClient } from './mcp-client'

function createRuntime(): McpToolRuntime {
  return {
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
  }
}

describe('mcp tool client', () => {
  it('filters disabled tools and returns semantic discovery outcomes', async () => {
    const runtime = createRuntime()
    const allowed = {
      serverName: 'filesystem',
      name: 'filesystem::search',
      toolName: 'search',
      exposure: 'router-only' as const,
      inputSchema: { type: 'object', properties: {} },
    }
    const disabled = {
      serverName: 'filesystem',
      name: 'filesystem::delete',
      toolName: 'delete',
      exposure: 'disabled' as const,
      inputSchema: { type: 'object', properties: {} },
    }
    vi.mocked(runtime.listTools)
      .mockResolvedValueOnce([allowed, disabled])
      .mockResolvedValueOnce([disabled])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('Bridge offline.'))

    const client = new McpToolClient(runtime)

    expect(await client.discover()).toEqual({ ok: true, tools: [allowed] })
    expect(await client.discover('filesystem::delete')).toEqual({ ok: false, reason: 'unavailable', name: 'filesystem::delete' })
    expect(await client.discover()).toEqual({ ok: false, reason: 'empty' })
    expect(await client.discover()).toEqual({ ok: false, reason: 'failed', message: 'Bridge offline.' })
  })

  it('returns runtime results and classifies pre-dispatch aborts versus unknown transport errors', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.callTool)
      .mockResolvedValueOnce({
        dispatchOutcome: 'response_received',
        content: [{ type: 'text', text: 'Captured.' }],
      })
      .mockRejectedValueOnce(new Error('Transport dropped.'))

    const client = new McpToolClient(runtime)

    expect(await client.invoke({ name: 'filesystem::capture', arguments: {} }, { callId: 'ok' })).toEqual({
      dispatchOutcome: 'response_received',
      content: [{ type: 'text', text: 'Captured.' }],
    })

    expect(await client.invoke({ name: 'filesystem::write', arguments: {} }, { callId: 'err' })).toEqual({
      dispatchOutcome: 'outcome_unknown',
      isError: true,
      content: [{ type: 'text', text: 'Transport dropped.' }],
    })

    expect(await client.invoke(
      { name: 'filesystem::read', arguments: {} },
      { callId: 'abort', signal: AbortSignal.abort(new Error('Stopped.')) },
    )).toEqual({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: 'Stopped.' }],
    })
    expect(runtime.callTool).toHaveBeenCalledTimes(2)
  })
})

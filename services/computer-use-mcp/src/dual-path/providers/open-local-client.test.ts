import type { DecisionInputSnapshot } from '../types'

import { describe, expect, it } from 'vitest'

import { OpenLocalClient, resolvePreferenceAdapterFlag } from './open-local-client'

function makeSnapshot(): DecisionInputSnapshot {
  return {
    scope: { project: 'p', session: 's', generation: 1, task: 't' },
    revision: { intent: 1, evidence: 0, policy: 0, preference: 0, throughSeq: 1 },
    systemPrompt: 'sys',
    userPrompt: 'usr',
    obligation: { kind: 'task', status: 'open', missing: [] },
    evidence: [],
    candidates: [
      { key: 'X', actionKind: 'observe', label: 'X' },
      { key: 'Y', actionKind: 'clarify', label: 'Y' },
    ],
    allowedKeys: ['X', 'Y'],
    missing: [],
    conflictBetweenVisibleSources: false,
    inputFingerprint: 'fp-1',
  }
}

describe('openLocalClient (D2 compact, L4 tools, preference adapter lifecycle)', () => {
  it('sends prefixText string on /v1/compact for both array and string inputs (D2)', async () => {
    const captured: Array<{ url: string, body: Record<string, unknown> }> = []
    const client = new OpenLocalClient({
      baseUrl: 'http://127.0.0.1:18080',
      enablePreferenceAdapter: true,
      fetchImpl: async (url, init) => {
        captured.push({
          url: String(url),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ summary: 'ok', hooksActive: 0, adapterActive: false }), { status: 200 })
      },
    })

    await client.compact(['line 1', 'line 2'])
    await client.compact('single line')

    expect(captured[0]?.url).toBe('http://127.0.0.1:18080/v1/compact')
    expect(captured[0]?.body.prefixText).toBe('line 1\nline 2')
    expect(captured[0]?.body.enablePrefAdapter).toBe(false)
    expect('prefixItems' in captured[0]!.body).toBe(false)

    expect(captured[1]?.body.prefixText).toBe('single line')
    expect(captured[1]?.body.enablePrefAdapter).toBe(false)
  })

  it('calls /v1/chat/tools and enforces enablePrefAdapter=false whenever purpose !== "chat"', async () => {
    const captured: Array<{ url: string, body: Record<string, unknown> }> = []
    const client = new OpenLocalClient({
      baseUrl: 'http://127.0.0.1:18080',
      enablePreferenceAdapter: true,
      fetchImpl: async (url, init) => {
        captured.push({
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {},
        })
        return new Response(JSON.stringify({ text: 'ok', toolCalls: [], hooksActive: 0 }), { status: 200 })
      },
    })

    expect(resolvePreferenceAdapterFlag('chat', true)).toBe(true)
    expect(resolvePreferenceAdapterFlag('action_selection', true)).toBe(false)
    expect(resolvePreferenceAdapterFlag('compact', true)).toBe(false)
    expect(resolvePreferenceAdapterFlag('fact_check', true)).toBe(false)
    expect(resolvePreferenceAdapterFlag('escalation', true)).toBe(false)

    const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object' } } }]

    await client.proposeToolCall([{ role: 'user', content: 'read file' }], tools, 128)
    expect(captured[0]?.url).toBe('http://127.0.0.1:18080/v1/chat/tools')
    expect(captured[0]?.body.purpose).toBe('action_selection')
    expect(captured[0]?.body.enablePrefAdapter).toBe(false)
    expect(captured[0]?.body.maxNewTokens).toBe(128)
    expect(captured[0]?.body.tools).toEqual(tools)

    await client.proposeToolCall([{ role: 'user', content: 'check fact' }], tools, 64, undefined, {
      purpose: 'fact_check',
      enablePrefAdapter: true,
    })
    expect(captured[1]?.body.purpose).toBe('fact_check')
    expect(captured[1]?.body.enablePrefAdapter).toBe(false)

    await client.proposeToolCall([{ role: 'user', content: 'hi' }], undefined, 64, undefined, {
      purpose: 'chat',
      enablePrefAdapter: true,
    })
    expect(captured[2]?.body.purpose).toBe('chat')
    expect(captured[2]?.body.enablePrefAdapter).toBe(true)

    await client.chat([{ role: 'user', content: 'hi' }])
    expect(captured[3]?.url).toBe('http://127.0.0.1:18080/v1/chat')
    expect(captured[3]?.body.enablePrefAdapter).toBe(true)
  })

  it('always disables preference adapter on /v1/propose even if enabled on client', async () => {
    let sentBody: Record<string, unknown> | undefined
    const client = new OpenLocalClient({
      baseUrl: 'http://127.0.0.1:18080',
      enablePreferenceAdapter: true,
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ candidateKey: 'X', raw: 'X', adapterActive: false }), { status: 200 })
      },
    })

    await client.propose(makeSnapshot())
    expect(sentBody?.purpose).toBe('action_selection')
    expect(sentBody?.enablePrefAdapter).toBe(false)
  })

  it('calls /v1/pref/load, /v1/pref/unload, and /v1/pref/status endpoints accurately', async () => {
    const calls: Array<{ method: string, url: string, body?: Record<string, unknown> }> = []
    const client = new OpenLocalClient({
      baseUrl: 'http://127.0.0.1:18080',
      fetchImpl: async (url, init) => {
        calls.push({
          method: init?.method ?? 'GET',
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined,
        })
        return new Response(JSON.stringify({ loaded: false, active_hooks: 0 }), { status: 200 })
      },
    })

    await client.loadPreferenceAdapter('delta.safetensors', 'pref_manifest.json')
    await client.unloadPreferenceAdapter()
    await client.getPreferenceStatus()

    expect(calls[0]).toEqual({
      method: 'POST',
      url: 'http://127.0.0.1:18080/v1/pref/load',
      body: { deltaPath: 'delta.safetensors', manifestPath: 'pref_manifest.json' },
    })
    expect(calls[1]).toEqual({
      method: 'POST',
      url: 'http://127.0.0.1:18080/v1/pref/unload',
      body: {},
    })
    expect(calls[2]).toEqual({
      method: 'GET',
      url: 'http://127.0.0.1:18080/v1/pref/status',
      body: undefined,
    })
  })
})

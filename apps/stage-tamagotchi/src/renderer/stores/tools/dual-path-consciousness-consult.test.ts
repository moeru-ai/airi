import { describe, expect, it, vi } from 'vitest'

import { runDualPathConsciousnessConsult } from './dual-path-consciousness-consult'

describe('runDualPathConsciousnessConsult', () => {
  it('throws when consciousness is not configured', async () => {
    await expect(runDualPathConsciousnessConsult({
      request: { systemPrompt: 'sys', userPrompt: 'usr' },
      signal: new AbortController().signal,
      consciousnessConfigured: false,
      activeProvider: 'openai',
      activeModel: 'gpt-4o-mini',
      generateText: vi.fn(),
    })).rejects.toThrow('not configured')
  })

  it('rejects delegating to airi-open-local itself', async () => {
    const generateText = vi.fn()
    await expect(runDualPathConsciousnessConsult({
      request: { systemPrompt: 'sys', userPrompt: 'usr' },
      signal: new AbortController().signal,
      consciousnessConfigured: true,
      activeProvider: 'airi-open-local',
      activeModel: 'gguf-q4-local',
      generateText,
    })).rejects.toThrow('open-local')
    expect(generateText).not.toHaveBeenCalled()
  })

  it('throws immediately when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled by host'))
    await expect(runDualPathConsciousnessConsult({
      request: { systemPrompt: 'sys', userPrompt: 'usr' },
      signal: controller.signal,
      consciousnessConfigured: true,
      activeProvider: 'google-generative-ai',
      activeModel: 'gemini-2.5-flash',
      generateText: vi.fn(),
    })).rejects.toThrow('cancelled by host')
  })

  it('strips paired reasoning blocks and returns provider/model metadata', async () => {
    const generateText = vi.fn(async () => '<think>internal reasoning</think>\n{"adviceText":"Observe first.","candidateKey":"observe"}')
    const res = await runDualPathConsciousnessConsult({
      request: { systemPrompt: 'advise', userPrompt: '{"subproblem":"inspect"}' },
      signal: new AbortController().signal,
      consciousnessConfigured: true,
      activeProvider: 'google-generative-ai',
      activeModel: 'gemini-2.5-flash',
      generateText,
    })
    expect(res).toEqual({
      text: '{"adviceText":"Observe first.","candidateKey":"observe"}',
      providerId: 'google-generative-ai',
      model: 'gemini-2.5-flash',
    })
  })
})

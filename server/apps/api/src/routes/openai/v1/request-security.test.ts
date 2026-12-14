import { describe, expect, it, vi } from 'vitest'

import { chatCompletionsAdapter } from '../../../services/adapters/llm/chat-completions'
import { responsesAdapter } from '../../../services/adapters/llm/responses'
import { estimateCancelledStreamCostUsage } from '../../../services/domain/billing/billing'
import {
  MAX_GENERATION_INPUT_TEXT_CHARS,
  MAX_GENERATION_OUTPUT_TOKENS,
  sanitizeChatCompletionsBody,
  sanitizeResponsesBody,
  stripDisallowedUpstreamFields,
  validateMediaUrl,
} from './request-security'

describe('openAI gateway request security', () => {
  it.each([
    { models: ['moonshotai/kimi-k3.1-pro'] },
    { provider: { only: ['Moonshot AI'], require_parameters: true } },
    { plugins: [{ id: 'web', enabled: true }] },
    { modalities: ['image', 'text'], image_config: { aspect_ratio: '1:1' } },
    { route: 'fallback' },
    { transforms: ['middle-out'] },
    { fallbacks: ['anthropic/claude-opus-5.5'] },
    { extra_body: { models: ['anthropic/claude-opus-5.5'] } },
  ])('blocks disallowed routing/extension parameters on Chat Completions and logs a warning: %j', (override) => {
    const warn = vi.fn()
    const logger = { withFields: vi.fn(() => ({ warn })) }

    expect(() => sanitizeChatCompletionsBody(
      { model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...override },
      { userId: 'attacker-1', logger },
    )).toThrow('Disallowed gateway parameters')

    expect(logger.withFields).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'attacker-1',
      protocol: 'chat-completions',
    }))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it.each([
    { models: ['google/gemini-3.1-pro-preview'] },
    { provider: { only: ['google-ai-studio'], allow_fallbacks: false } },
    { plugins: [{ id: 'web' }] },
    { modalities: ['image', 'text'] },
    { image_config: { aspect_ratio: '1:1' } },
  ])('blocks disallowed routing/extension parameters on Responses: %j', (override) => {
    expect(() => sanitizeResponsesBody({ model: 'auto', input: 'hi', ...override })).toThrow('Disallowed gateway parameters')
  })

  it('strips unknown top-level keys outside the allowlist while keeping legitimate client fields', () => {
    const warn = vi.fn()
    const logger = { withFields: vi.fn(() => ({ warn })) }

    const chat = sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.7,
      user: 'local_airi_native_stress_client',
      custom_unknown_flag: true,
    }, { userId: 'u-1', logger })

    expect(chat.body).toEqual({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.7,
      max_tokens: MAX_GENERATION_OUTPUT_TOKENS,
    })
    expect(chat.strippedUnknownKeys).toEqual(['user', 'custom_unknown_flag'])
    expect(warn).toHaveBeenCalledTimes(1)

    const resp = sanitizeResponsesBody({
      model: 'auto',
      input: 'hello',
      store: false,
      include: ['reasoning.encrypted_content'],
      stop: ['ZXQ_NEVER_APPEARS'],
    })

    expect(resp.body).toEqual({
      model: 'auto',
      input: 'hello',
      store: false,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: MAX_GENERATION_OUTPUT_TOKENS,
    })
    expect(resp.strippedUnknownKeys).toEqual(['stop'])
  })

  it('applies the server ceiling when omitted while keeping smaller explicit output limits', () => {
    const smallerChat = sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 1024,
    })
    expect(smallerChat.body.max_completion_tokens).toBe(1024)
    expect(smallerChat.body.max_tokens).toBeUndefined()

    const smallerResp = sanitizeResponsesBody({
      model: 'auto',
      input: 'hi',
      max_output_tokens: 2048,
    })
    expect(smallerResp.body.max_output_tokens).toBe(2048)
  })

  it('clamps excessive output token limits and rejects non-positive values', () => {
    const clampedChat = sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 943_718,
      max_completion_tokens: 50_000,
    })
    expect(clampedChat.body.max_tokens).toBe(MAX_GENERATION_OUTPUT_TOKENS)
    expect(clampedChat.body.max_completion_tokens).toBe(MAX_GENERATION_OUTPUT_TOKENS)

    const clampedResp = sanitizeResponsesBody({
      model: 'auto',
      input: 'hi',
      max_output_tokens: 40_000,
    })
    expect(clampedResp.body.max_output_tokens).toBe(MAX_GENERATION_OUTPUT_TOKENS)

    expect(() => sanitizeChatCompletionsBody({ model: 'auto', messages: [], max_tokens: -1 })).toThrow('max_tokens must be a positive integer')
    expect(() => sanitizeChatCompletionsBody({ model: 'auto', messages: [], max_tokens: 0 })).toThrow('max_tokens must be a positive integer')
    expect(() => sanitizeResponsesBody({ model: 'auto', input: 'hi', max_output_tokens: -5 })).toThrow('max_output_tokens must be a positive integer')
  })

  it('rejects oversized text input while exempting inline data URIs only in media fields', () => {
    const oversized = 'a'.repeat(MAX_GENERATION_INPUT_TEXT_CHARS + 1)
    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: oversized }],
    })).toThrow('Generation input exceeds maximum text length')

    // Ordinary text starting with `data:` must NOT bypass text length checks or pricing.
    const spoofedDataPrefix = `data:text/plain,${'a'.repeat(MAX_GENERATION_INPUT_TEXT_CHARS + 1)}`
    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: spoofedDataPrefix }],
    })).toThrow('Generation input exceeds maximum text length')
    expect(() => sanitizeResponsesBody({
      model: 'auto',
      input: spoofedDataPrefix,
    })).toThrow('Generation input exceeds maximum text length')

    const largeBase64Image = `data:image/png;base64,${'A'.repeat(MAX_GENERATION_INPUT_TEXT_CHARS + 50_000)}`
    const largeAudioBase64 = 'B'.repeat(MAX_GENERATION_INPUT_TEXT_CHARS + 50_000)
    const valid = sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'describe this image and audio' },
          { type: 'image_url', image_url: { url: largeBase64Image } },
          { type: 'input_audio', input_audio: { data: largeAudioBase64, format: 'wav' } },
          { type: 'file', file: { file_data: largeAudioBase64, filename: 'clip.bin' } },
        ],
      }],
    })
    expect(valid.inputTextChars).toBeLessThan(200)

    const validResponses = sanitizeResponsesBody({
      model: 'auto',
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'transcribe' },
          { type: 'input_audio', input_audio: { data: largeAudioBase64, format: 'mp3' } },
          { type: 'input_file', file_data: largeAudioBase64, filename: 'doc.pdf' },
        ],
      }],
    })
    expect(validResponses.inputTextChars).toBeLessThan(200)
  })

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/',
    'http://127.0.0.1:22/',
    'http://localhost/',
    'http://sub.localhost/a.png',
    'http://10.0.0.1/internal.png',
    'http://172.16.0.1/internal.png',
    'http://192.168.1.10/internal.png',
    'http://100.64.0.1/cgnat.png',
    'http://0.0.0.0/',
    'http://2130706433/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'file:///etc/passwd',
    'gopher://127.0.0.1:6379/',
    'https://user:secret@example.com/a.png',
  ])('blocks SSRF / private media URL: %s', (badUrl) => {
    expect(() => validateMediaUrl(badUrl)).toThrow()
    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: badUrl } }] }],
    })).toThrow()
  })

  it.each([
    'https://example.com/image.png',
    'data:image/png;base64,iVBORw0KGgo=',
    'data:video/mp4;base64,AAAA',
  ])('allows public HTTPS and inline data media URLs: %s', (goodUrl) => {
    expect(() => validateMediaUrl(goodUrl)).not.toThrow()
  })

  it('strips routing override keys defensively inside LLM upstream adapters', () => {
    const cleaned = stripDisallowedUpstreamFields({
      model: 'auto',
      models: ['moonshotai/kimi-k3.1-pro'],
      provider: { only: ['Moonshot AI'] },
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(cleaned).toEqual({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] })

    const chatReq = chatCompletionsAdapter.request({
      upstream: { baseURL: 'https://openrouter.ai/api/v1', overrideModel: 'openai/gpt-5.6-luna', keys: [], headerTemplate: 'bearer', headers: {} },
      request: {
        modelName: 'chat-auto',
        body: { model: 'auto', models: ['anthropic/claude-opus-5.5'], provider: { only: ['anthropic'] }, messages: [] },
        headers: {},
      },
      apiKey: 'test-key',
    })
    expect(JSON.parse(chatReq.init.body as string)).toEqual({ model: 'openai/gpt-5.6-luna', messages: [] })

    const respReq = responsesAdapter.request({
      upstream: { baseURL: 'https://openrouter.ai/api/v1', overrideModel: 'openai/gpt-5.6-luna', keys: [], headerTemplate: 'bearer', headers: {} },
      request: {
        modelName: 'chat-auto',
        body: { model: 'auto', models: ['moonshotai/kimi-k3.1-pro'], plugins: [{ id: 'web' }], input: 'hi' },
        headers: {},
      },
      apiKey: 'test-key',
    })
    expect(JSON.parse(respReq.init.body as string)).toEqual({ model: 'openai/gpt-5.6-luna', input: 'hi' })
  })

  it('estimates a positive conservative USD cost for delivered-then-cancelled streams', () => {
    const small = estimateCancelledStreamCostUsage({ inputTextChars: 100, outputChars: 20, requestId: 'req-1' })
    expect(small.costUsd).toBe(0.0005)
    expect(small.generationId).toBe('cancelled:req-1')

    const large = estimateCancelledStreamCostUsage({ inputTextChars: 400_000, outputChars: 16_000, generationId: 'gen-1', requestId: 'req-2' })
    expect(large.promptTokens).toBe(100_000)
    expect(large.completionTokens).toBe(4_000)
    expect(large.generationId).toBe('gen-1')
    expect(large.costUsd).toBeCloseTo(0.116, 5)
  })

  it('emits structured security events for every blocked or stripped guardrail reason', () => {
    const events: Array<{ reason: string, protocol: string }> = []
    const onSecurityEvent = (reason: string, protocol: string) => {
      events.push({ reason, protocol })
    }

    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      models: ['moonshotai/kimi-k3.1-pro'],
      messages: [{ role: 'user', content: 'hi' }],
    }, { onSecurityEvent })).toThrow()

    sanitizeChatCompletionsBody({
      model: 'auto',
      custom_unknown_flag: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, { onSecurityEvent })

    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      max_tokens: 0,
      messages: [{ role: 'user', content: 'hi' }],
    }, { onSecurityEvent })).toThrow()

    expect(() => sanitizeChatCompletionsBody({
      model: 'auto',
      messages: [{ role: 'user', content: 'x'.repeat(MAX_GENERATION_INPUT_TEXT_CHARS + 1) }],
    }, { onSecurityEvent })).toThrow()

    expect(() => sanitizeResponsesBody({
      model: 'auto',
      input: [{
        role: 'user',
        content: [{ type: 'input_image', image_url: 'http://169.254.169.254/latest/meta-data/' }],
      }],
    }, { onSecurityEvent })).toThrow()

    expect(events).toEqual([
      { reason: 'disallowed_parameters', protocol: 'chat-completions' },
      { reason: 'stripped_unknown_parameters', protocol: 'chat-completions' },
      { reason: 'invalid_output_limit', protocol: 'chat-completions' },
      { reason: 'input_too_large', protocol: 'chat-completions' },
      { reason: 'disallowed_media_url', protocol: 'responses' },
    ])
  })
})

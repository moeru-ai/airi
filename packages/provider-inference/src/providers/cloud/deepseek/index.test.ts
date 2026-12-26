import type { ChatProvider, ChatRequestOptions, ProviderInstance } from '../../../types'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerDeepSeek } from './index'

function isDeepSeekChatProvider(provider: ProviderInstance): provider is ChatProvider<ChatRequestOptions> {
  return 'chat' in provider && typeof provider.chat === 'function'
}

async function createDeepSeekChatProvider(
  thinkingMode: 'auto' | 'disable' | 'enable',
): Promise<ChatProvider<ChatRequestOptions>> {
  const provider = await providerDeepSeek.createProvider({
    apiKey: 'sk-test',
    baseUrl: 'https://api.deepseek.com/',
    thinkingMode,
  })

  if (!isDeepSeekChatProvider(provider))
    throw new Error('DeepSeek provider must support chat')

  return provider
}

async function captureRequestBody(
  provider: ChatProvider<ChatRequestOptions>,
  model: string,
  options?: ChatRequestOptions,
): Promise<Record<string, unknown>> {
  let capturedBody: Record<string, unknown> | undefined
  vi.stubGlobal('fetch', vi.fn(async (request: Request) => {
    capturedBody = JSON.parse(await request.clone().text()) as Record<string, unknown>
    return new Response('data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
      status: 200,
    })
  }))

  const generationRequest = provider.chat(model, options)
  await generationRequest.model({ input: 'ping' })
  return capturedBody ?? {}
}

describe('providerDeepSeek.createProvider chat options', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('should not set thinking when thinkingMode is auto', async () => {
    const provider = await createDeepSeekChatProvider('auto')

    const body = await captureRequestBody(provider, 'deepseek-chat')
    expect(body).not.toHaveProperty('thinking')
  })

  it('should set thinking disabled when thinkingMode is disable', async () => {
    const provider = await createDeepSeekChatProvider('disable')

    const body = await captureRequestBody(provider, 'deepseek-chat')
    expect(body).toMatchObject({
      thinking: { type: 'disabled' },
    })
  })

  it('should set thinking enabled when thinkingMode is enable', async () => {
    const provider = await createDeepSeekChatProvider('enable')

    const body = await captureRequestBody(provider, 'deepseek-chat')
    expect(body).toMatchObject({
      thinking: { type: 'enabled' },
    })
  })

  it('should prioritize request reasoning over the provider setting', async () => {
    const provider = await createDeepSeekChatProvider('enable')

    const body = await captureRequestBody(provider, 'deepseek-chat', { reasoning: 'disabled' })
    expect(body).toMatchObject({
      thinking: { type: 'disabled' },
    })
  })
})

import type { Conversation, StreamOptions } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'

import { beforeEach, expect, it, vi } from 'vitest'

import { useTextGeneration } from './text-generation'

const ports = vi.hoisted(() => ({
  getProvider: vi.fn(),
  stream: vi.fn(),
  syntheticDispatch: vi.fn(),
}))
vi.mock('../stores/ai/chat-llm/llm', () => ({
  useLLM: () => ({ stream: ports.stream }),
}))
vi.mock('../stores/providers/provider', () => ({
  useProviderStore: () => ({ getChatProviderInstance: ports.getProvider }),
}))

const sameRoute = 'https://same-fixture.invalid/v1/'
const selection = { providerId: 'fixture-provider', model: 'fixture-model' }
const conversation: Conversation = { turns: [] }

beforeEach(() => {
  vi.resetAllMocks()
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4963489404
it.each([
  { endpoint: sameRoute, settle: false, allowed: true },
  { endpoint: 'https://other-fixture.invalid/v1/', settle: false, allowed: false },
  { endpoint: sameRoute, settle: true, allowed: false },
])('checks the actual review request and current binding before synthetic dispatch (Issue #3853) %j', async ({ endpoint, settle, allowed }) => {
  let current = true
  const provider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', model: vi.fn(), config: { model, baseURL: endpoint as `${string}/` } }),
  }
  ports.getProvider.mockResolvedValue(provider)
  ports.stream.mockImplementation(async (model: string, provider: GenerationProvider, input: Conversation, options: StreamOptions) => {
    const request = provider.generation(model)
    const providerId = options.providerId
    if (!options.prepareConversation || !options.contextDispatch)
      throw new Error('Expected a guarded review')
    await options.prepareConversation(input, { model, providerId, request, scope: 'fixture', measureContextBytes: () => 0 })
    if (settle)
      current = false
    options.contextDispatch.assertCurrent()
    ports.syntheticDispatch(request)
    await options.onStreamEvent?.({ type: 'text-delta', text: 'synthetic result' })
  })
  const generate = useTextGeneration().generateText(selection, {
    contextDispatch: {
      scope: 'fixture',
      assertCurrent() {
        if (!current)
          throw new Error('The local binding settled')
      },
    },
    async assertProvider({ providerId, request }) {
      if (providerId !== selection.providerId || request.config.model !== selection.model || request.config.baseURL !== sameRoute)
        throw new Error('The fixture route changed')
    },
  })
  const pending = generate(conversation, new AbortController().signal)
  if (allowed) {
    await expect(pending).resolves.toBe('synthetic result')
    expect(ports.syntheticDispatch).toHaveBeenCalledTimes(1)
  }
  else {
    await expect(pending).rejects.toThrow(/fixture route changed|binding settled/)
    expect(ports.syntheticDispatch).not.toHaveBeenCalled()
  }
})

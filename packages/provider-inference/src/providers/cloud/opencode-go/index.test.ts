import type { ChatProvider, ModelProvider } from '../../../types'

import { listModels } from '@xsai/model'
import { generateText } from '@xsai/text'
import { afterEach, expect, it, vi } from 'vitest'

import { providerOpenCodeGo } from '.'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('reuses the OpenCode Go session across chats and omits it from the model catalog', async () => {
  const requests: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    return request.url.endsWith('/models')
      ? Response.json({ data: [] })
      : Response.json({ error: { message: 'stop' } }, { status: 400 })
  })
  const provider = await providerOpenCodeGo.createProvider({ apiKey: 'test', baseUrl: 'https://api.example.com/v1/' }) as ChatProvider & ModelProvider
  for (const model of ['first', 'second'])
    await expect(generateText(provider.chat(model).model, { input: 'ping' })).rejects.toThrow()

  await listModels(provider.model())
  const [first, second, catalog] = requests
  const session = first.headers.get('x-opencode-session')
  expect(first.url).toBe('https://api.example.com/v1/chat/completions')
  expect(session).toMatch(/^ses_.+/)
  expect(second.headers.get('x-opencode-session')).toBe(session)
  expect(catalog.url).toBe('https://api.example.com/v1/models')
  expect(catalog.headers.has('x-opencode-session')).toBe(false)
})

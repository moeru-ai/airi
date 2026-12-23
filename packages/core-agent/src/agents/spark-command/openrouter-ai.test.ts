import type { JsonSchema } from 'xsschema'

import { getDefinedProvider } from '@proj-airi/provider-inference'
import { generateText } from '@xsai/text'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSparkCommandTool } from './tools'

const providerOpenRouterAI = getDefinedProvider('openrouter-ai')!

interface ChatRequestBody {
  tools: Array<{
    function: {
      name: string
      parameters: JsonSchema
    }
  }>
}

function isJsonSchema(value: JsonSchema | boolean | undefined): value is JsonSchema {
  return Boolean(value && typeof value === 'object')
}

function getArraySchema(schema?: JsonSchema): JsonSchema | undefined {
  if (!schema)
    return undefined

  if (schema.type === 'array')
    return schema

  return schema.anyOf?.filter(isJsonSchema).find(candidate => candidate.type === 'array')
}

describe('providerOpenRouterAI tool schemas', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the canonical nullable anyOf when it sends a chat request', async () => {
    const tools = await createSparkCommandTool({
      sendSparkCommand: () => undefined,
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const provider = await providerOpenRouterAI.createProvider({
      apiKey: 'test-key',
    })
    if (!('chat' in provider) || !provider.chat)
      throw new Error('OpenRouter did not create a chat provider.')

    await generateText(provider.chat('google/gemini-test').model, {
      input: [],
      tools,
    })

    const request = fetchMock.mock.calls[0]?.[0]
    if (!(request instanceof Request))
      throw new Error('OpenRouter did not send a Request.')

    const body = JSON.parse(await request.text()) as ChatRequestBody
    const sparkTool = body.tools.find(tool => tool.function.name === 'builtIn_emitSparkCommand')
    const contexts = getArraySchema(sparkTool?.function.parameters.properties?.contexts as JsonSchema)
    const contextItem = contexts?.items as JsonSchema
    const metadata = getArraySchema(contextItem.properties?.metadata as JsonSchema)
    const metadataItem = metadata?.items as JsonSchema
    const metadataValue = metadataItem.properties?.value as JsonSchema

    expect(metadataValue.type).toBeUndefined()
    expect(metadataValue.anyOf).toEqual([
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'null' },
    ])
  })
})

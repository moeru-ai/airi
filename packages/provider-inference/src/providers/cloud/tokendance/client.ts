import type { GenerationProvider } from '../../../types'

import * as v from 'valibot'

import { createOpenAICompatibleProvider } from '../../../xsai'

const gateway = 'https://tokendance.space/gateway/v1/'

const catalog = v.object({
  data: v.array(v.object({
    id: v.pipe(v.string(), v.nonEmpty()),
    name: v.optional(v.string()),
    context_length: v.optional(v.number()),
    supported_protocols: v.nullish(v.array(v.string())),
  })),
})

const keyInfo = v.object({ effective_rpm: v.number() })

/** The settings form can create a client before the user enters a key. */
export function createClient(apiKey?: string) {
  const provider = createOpenAICompatibleProvider({
    apiKey: apiKey?.trim(),
    baseURL: gateway,
    headers: { 'X-App-URL': 'https://airi.moeru.ai' },
  })
  const generation: GenerationProvider['generation'] = (model, options) => {
    const request = provider.generation(model, options)
    if (!model.startsWith('deepseek-'))
      return request

    return {
      ...request,
      model: (input) => {
        const { tools } = input
        if (!tools?.some(tool => tool.strict) || tools.every(tool => tool.strict))
          return request.model(input)

        // DeepSeek requires one mode for all functions. Tools with optional arguments need non-strict mode.
        // https://api-docs.deepseek.com/guides/tool_calls/
        return request.model({ ...input, tools: tools.map(tool => ({ ...tool, strict: false })) })
      },
    }
  }
  return { ...provider, chat: generation, generation }
}

/** Model discovery works without a key. Only chat models belong in this list. */
export async function listModels() {
  const response = await fetch(`${gateway}models`, { signal: AbortSignal.timeout(10000) })
  if (!response.ok)
    throw new Error(`TokenDance model list failed (HTTP ${response.status}).`)

  const { data } = v.parse(catalog, await response.json())
  return data
    // MiMo also uses Chat Completions to synthesize speech.
    .filter(model => model.supported_protocols?.includes('openai:chat-completions') && !/(?:^|-)tts(?:-|$)/i.test(model.id))
    .map(model => ({
      id: model.id,
      name: model.name || model.id,
      provider: 'tokendance',
      contextLength: model.context_length,
    }))
}

/** Check the key against the portal because the model catalog accepts anonymous requests. */
export async function checkKey(apiKey: string) {
  const response = await fetch('https://tokendance.space/portal/api/v1/key', {
    headers: { Authorization: `Bearer ${apiKey.trim()}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok)
    throw new Error(`TokenDance key check failed (HTTP ${response.status}).`)

  if (!v.is(keyInfo, await response.json()))
    throw new Error('TokenDance returned an invalid key response.')
}

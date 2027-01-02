import type { Content, GenerateContentResponse, Part } from '@google/genai'
import type { AssistantMessageContent, LanguageModel, LanguageModelOptions, TextEvent } from '@xsai/text'

import type { GenerationRequest } from '../../../types'

import { FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel } from '@google/genai'
import { resolveSchema } from '@xsai/text/internal'

declare module '@xsai/text' {
  interface PartProviderMetadata {
    gemini?: { thoughtSignature?: string }
  }
}

function project(input: LanguageModelOptions['input']) {
  const contents: Content[] = []
  const system: Part[] = []
  const calls = new Map<string, string>()
  const messages = typeof input === 'string' ? [{ role: 'user', content: input } as const] : input
  for (const message of messages) {
    const parts: Part[] = []
    const items = typeof message.content === 'string' ? [{ type: 'text', text: message.content } as const] : message.content
    for (const item of items) {
      if (item.type === 'text') {
        parts.push({ text: item.text })
      }
      else if (item.type === 'tool-call') {
        calls.set(item.callId, item.name)
        const signature = item.providerMetadata?.gemini?.thoughtSignature
        parts.push({
          functionCall: { id: item.callId, name: item.name, args: JSON.parse(item.arguments) },
          thoughtSignature: signature,
        })
      }
      else if (item.type === 'tool-result') {
        const name = calls.get(item.callId)
        if (!name)
          throw new Error('Missing Gemini function call for this result')
        parts.push({ functionResponse: { id: item.callId, name, response: { [item.isError ? 'error' : 'output']: item.output } } })
      }
      else if (item.type === 'image' || item.type === 'audio' || item.type === 'file') {
        const match = /^data:([^;,]+);base64,(.+)$/su.exec(String(item.data))
        if (!match)
          throw new Error('Gemini media requires an inline data URL')
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } })
      }
    }
    if (message.role === 'system')
      system.push(...parts)
    else if (parts.length)
      contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts })
  }
  return { contents, systemInstruction: system.length ? { parts: system } : undefined }
}

async function* events(stream: AsyncGenerator<GenerateContentResponse>): AsyncGenerator<TextEvent> {
  yield { type: 'step.start' }
  const content: AssistantMessageContent[] = []
  let finish: string | undefined
  let usage: GenerateContentResponse['usageMetadata']
  let called = false
  for await (const chunk of stream) {
    usage = chunk.usageMetadata ?? usage
    const candidate = chunk.candidates?.[0]
    if (!candidate)
      continue
    if (finish || chunk.candidates?.length !== 1)
      throw new Error('Unexpected Gemini candidate')
    for (const part of candidate.content?.parts ?? []) {
      const index = content.length
      const call = part.functionCall
      if (call?.name) {
        called = true
        const callId = call.id || crypto.randomUUID()
        const args = JSON.stringify(call.args ?? {})
        content.push({ type: 'tool-call', name: call.name, callId, arguments: args, providerMetadata: { gemini: { thoughtSignature: part.thoughtSignature } } })
        yield { type: 'content.start', index, contentType: 'tool-call' }
        yield { type: 'tool-call.delta', index, callId, name: call.name, delta: args }
      }
      else if (part.text && !part.thought) {
        content.push({ type: 'text', text: part.text })
        yield { type: 'content.start', index, contentType: 'text' }
        yield { type: 'text.delta', index, delta: part.text }
      }
      else {
        continue
      }
      yield { type: 'content.end', index, content: content[index] }
    }
    finish = candidate.finishReason
  }
  if (!finish)
    throw new Error('Gemini stream ended without a finish reason')
  yield {
    type: 'step.end',
    message: { role: 'assistant', content },
    status: finish === 'STOP' ? 'completed' : 'incomplete',
    reason: finish === 'STOP' ? called ? 'tool-calls' : 'stop' : finish === 'MAX_TOKENS' ? 'length' : 'content-filter',
    usage: usage && {
      inputTokens: usage.promptTokenCount ?? 0,
      outputTokens: usage.candidatesTokenCount ?? 0,
      totalTokens: usage.totalTokenCount ?? 0,
      reasoningTokens: usage.thoughtsTokenCount,
    },
  }
}

function thinking(model: string, effort?: string) {
  if (!effort)
    return
  if (model.startsWith('gemini-2.5'))
    return { thinkingBudget: ({ none: 0, minimal: 128, low: 1024, medium: 8192, high: 24576 })[effort] }
  return { thinkingLevel: ThinkingLevel[effort.toUpperCase() as keyof typeof ThinkingLevel] }
}

export function nativeGemini(apiKey: string, baseURL: string, model: string, reasoningEffort?: string): GenerationRequest {
  function bind(send?: (request: Request) => Promise<Response>): LanguageModel {
    return async (options) => {
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(options.headers ?? {})) {
        if (value !== undefined)
          headers[key] = value
      }
      const client = new GoogleGenAI({
        apiKey,
        httpOptions: {
          baseUrl: baseURL,
          apiVersion: '',
          retryOptions: { attempts: 1 },
          headers,
          fetch: (url, init) => (send ?? fetch)(new Request(url, { ...init, redirect: 'error' })),
        },
      })
      const { contents, systemInstruction } = project(options.input)
      const choice = options.toolChoice
      const declarations = options.tools?.map(tool => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: tool.inputSchema.schema,
      }))
      const result = await client.models.generateContentStream({
        model,
        contents,
        config: {
          systemInstruction,
          abortSignal: options.signal,
          maxOutputTokens: options.maxOutputTokens,
          temperature: options.temperature,
          topP: options.topP,
          stopSequences: options.stopSequences && [...options.stopSequences],
          thinkingConfig: thinking(model, options.reasoningEffort ?? reasoningEffort),
          responseMimeType: options.outputFormat && 'application/json',
          responseJsonSchema: options.outputFormat && resolveSchema(options.outputFormat).schema,
          tools: declarations?.length && choice !== 'none' ? [{ functionDeclarations: declarations }] : undefined,
          toolConfig: choice === 'required' || typeof choice === 'object'
            ? { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY, allowedFunctionNames: typeof choice === 'object' ? [choice.name] : undefined } }
            : undefined,
        },
      })
      const iterator = events(result)
      return new ReadableStream<TextEvent>({
        async pull(controller) {
          const next = await iterator.next()
          if (next.done)
            controller.close()
          else
            controller.enqueue(next.value)
        },
        async cancel() {
          await iterator.return(undefined)
        },
      })
    }
  }
  return { protocol: 'gemini', config: { model, apiKey, baseURL, reasoningEffort }, model: bind(), withFetch: bind }
}

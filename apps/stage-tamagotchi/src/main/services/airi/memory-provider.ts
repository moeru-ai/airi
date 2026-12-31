import type { MemoryDelivery } from '../../../shared/eventa/memory'
import type { ProviderRoute } from './memory-host'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { useLlmmarkerParser } from '@proj-airi/core-agent'

import * as v from 'valibot'

const tokens = v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(32768)))
const wire = v.object({
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(160), v.regex(/^\S+$/u)),
  stream: v.optional(v.boolean()),
  max_tokens: tokens,
  max_completion_tokens: tokens,
  max_output_tokens: tokens,
})

function destination(input: MemoryDelivery) {
  const { base, model, provider, protocol } = input.selection
  const url = new URL(input.endpoint)
  const root = new URL(base)
  if (!['chat', 'responses', 'gemini'].includes(protocol) || typeof provider !== 'string' || !provider || provider.length > 256
    || url.username || url.password || url.hash || url.href !== input.endpoint || url.href.length > 512
    || root.username || root.password || root.hash || root.origin !== url.origin) {
    return
  }
  const local = /^(?:localhost|\[::1\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/u.test(url.hostname)
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || !local))
    return
  for (const [key, value] of url.searchParams) {
    if (key === 'alt' && value === 'sse' && protocol === 'gemini')
      continue
    if (key !== 'api-version' || !/^[\w.-]{1,64}$/u.test(value))
      return
  }
  const prefix = root.pathname.replace(/\/?$/u, '/')
  if (protocol === 'gemini') {
    const path = `${prefix}models/${encodeURIComponent(model)}`
    if (url.pathname !== `${path}:generateContent` && url.pathname !== `${path}:streamGenerateContent`)
      return
  }
  else if (url.pathname !== prefix + (protocol === 'responses' ? 'responses' : 'chat/completions')) {
    return
  }
  return url
}

interface ToolCall {
  id?: string
  name: string
}

// A tool result can resume a turn only when the same provider issued the
// corresponding calls. It cannot stand in for the user's original message.
function continuedUser(entries: unknown, protocol: ProviderRoute['protocol'], calls: ToolCall[]) {
  if (!Array.isArray(entries) || !calls.length)
    return
  const pending = new Map<string, string>()
  if (protocol === 'chat') {
    const assistant = entries.at(-calls.length - 1)
    if (assistant?.role !== 'assistant' || assistant.tool_calls?.length !== calls.length)
      return
    for (const { id, name } of calls) {
      if (!id)
        return
      pending.set(id, name)
    }
    for (const call of assistant.tool_calls) {
      if (call.type !== 'function' || pending.get(call.id) !== call.function?.name)
        return
    }
    if (new Set(assistant.tool_calls.map((call: { id: string }) => call.id)).size !== calls.length)
      return
    for (const result of entries.slice(-calls.length)) {
      if (result?.role !== 'tool' || !pending.delete(result.tool_call_id))
        return
    }
  }
  else if (protocol === 'responses') {
    for (const { id, name } of calls) {
      if (!id || !entries.some(item => item.type === 'function_call' && item.call_id === id && item.name === name))
        return
      pending.set(id, name)
    }
    for (const result of entries.slice(-calls.length)) {
      if (result?.type !== 'function_call_output' || !pending.delete(result.call_id))
        return
    }
  }
  else {
    const results = entries.at(-1)?.parts
    if (results?.length !== calls.length)
      return
    for (const [index, call] of calls.entries()) {
      const result = results[index]?.functionResponse
      if (result?.name !== call.name || (call.id && call.id !== result.id))
        return
    }
  }
  return entries.findLast(entry => entry.role === 'user' && (protocol !== 'gemini' || entry.parts?.some((part: { text?: string }) => typeof part.text === 'string')))
}

/** Match the final wire request to the configured provider before asking for consent. */
export function providerRoute(input: MemoryDelivery, calls?: ToolCall[]) {
  try {
    const url = destination(input)
    if (!url || typeof input.body !== 'string' || Buffer.byteLength(input.body) > 131072
      || typeof input.text !== 'string' || !input.text.trim() || Buffer.byteLength(input.text) > 4096) {
      return
    }
    const { protocol, model, provider } = input.selection
    const native = protocol === 'gemini'
    const body = JSON.parse(input.body)
    const request = v.parse(wire, native ? { model, max_output_tokens: body.generationConfig?.maxOutputTokens } : body)
    if (request.model !== model || (native && 'model' in body))
      return
    const fields = { chat: 'messages', responses: 'input', gemini: 'contents' } as const
    const entries = body[fields[protocol]]
    const last = calls
      ? continuedUser(entries, protocol, calls)
      : protocol === 'responses' && typeof entries === 'string'
        ? { role: 'user', content: entries }
        : Array.isArray(entries) ? entries.at(-1) : undefined
    const content = native ? last?.parts : last?.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter(part => native ? !part.thought : ['input_text', 'text'].includes(part.type)).map(part => part.text).join('')
        : ''
    const projected = text.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /u, '')
    if (last?.role !== 'user' || (projected !== input.text && !projected.startsWith(`${input.text}\n[Context]\n- system:airi-runtime-prompt: `)))
      return
    const defaults = v.array(v.object({
      type: v.literal('function'),
      function: v.object({ name: v.pipe(v.string(), v.nonEmpty()) }),
    }))
    const responseTools = v.array(v.object({ type: v.literal('function'), name: v.pipe(v.string(), v.nonEmpty()) }))
    const declarations = v.array(v.strictObject({
      functionDeclarations: v.array(v.object({ name: v.pipe(v.string(), v.nonEmpty()) })),
    }))
    const supported = native ? declarations : protocol === 'responses' ? responseTools : defaults
    const disclose = !calls && (body.tools === undefined || (Array.isArray(body.tools) && (!body.tools.length || v.is(supported, body.tools))))
      && (!body.tool_choice || ['auto', 'none'].includes(body.tool_choice)) && !body.functions && !body.function_call
      && !body.previous_response_id && !body.conversation && !body.cachedContent && !body.toolConfig
      && !body.background && !body.web_search_options && body.store !== true
    const headers = new Headers(input.headers)
    const account: string[][] = []
    for (const [name, value] of headers) {
      if (/^(?:host|cookie|connection|content-length|transfer-encoding|upgrade|origin|referer|proxy-.*|sec-.*|forwarded|x-forwarded-.*)$/u.test(name))
        return
      if (!/^(?:traceparent|tracestate|x-request-id|x-airi-.*)$/u.test(name))
        account.push([name, value])
    }
    const identity = createHash('sha256').update(JSON.stringify([provider, protocol, url.href, model, account])).digest('hex')
    const route: ProviderRoute = {
      endpoint: url.href,
      model,
      provider: createHash('sha256').update(provider).digest('hex'),
      protocol,
      tokenizer: 'bytes',
    }
    const reserve = Math.max(request.max_tokens ?? 0, request.max_completion_tokens ?? 0, request.max_output_tokens ?? 0) || 8192
    return { route, reserve, disclose, candidate: input.body, headers, identity }
  }
  catch {
    return undefined
  }
}

/** Match the persisted assistant text against a complete, bounded provider response. */
export class ProviderCompletion {
  pending?: ToolCall[]
  #chunks: Uint8Array[] = []
  #size = 0

  append(chunk: Uint8Array) {
    this.#size += chunk.length
    if (this.#size <= 262144)
      this.#chunks.push(chunk)
  }

  async finish(protocol: ProviderRoute['protocol'], cancelled = false) {
    if (this.#size > 262144)
      return
    this.pending = undefined
    const calls = new Map<number, ToolCall>()
    let text = ''
    let complete = false
    let terminal = false
    try {
      const raw = Buffer.concat(this.#chunks).toString('utf8')
      const json = raw.trimStart().startsWith('{')
      if (json && cancelled)
        return
      for (const line of json ? [raw] : raw.split(/\r?\n/u)) {
        if (!json && !line.startsWith('data:'))
          continue
        const data = json ? line : line.slice(5).trim()
        if (data === '[DONE]') {
          terminal = true
          break
        }
        const event = JSON.parse(data)
        if (event.error || event.type === 'response.failed' || event.type === 'response.incomplete')
          return
        if (protocol === 'chat') {
          const choice = event.choices?.[0]
          if (!choice)
            continue
          const message = json ? choice.message : choice.delta
          if (event.choices.length !== 1 || message?.function_call || choice.index !== 0 || complete)
            return
          for (const [position, call] of (message?.tool_calls ?? []).entries()) {
            const index = call.index ?? position
            const prior = calls.get(index)
            if (!Number.isSafeInteger(index) || index < 0 || index >= 64 || (prior?.id && call.id && prior.id !== call.id))
              return
            calls.set(index, { id: call.id ?? prior?.id, name: (prior?.name ?? '') + (call.function?.name ?? '') })
          }
          if (choice.finish_reason && choice.finish_reason !== (calls.size ? 'tool_calls' : 'stop'))
            return
          if (typeof message?.content === 'string')
            text += message.content
          complete = !!choice.finish_reason
        }
        else if (protocol === 'gemini') {
          const candidate = event.candidates?.[0]
          if (!candidate)
            continue
          if (complete || event.candidates.length !== 1 || candidate.index > 0)
            return
          for (const part of candidate.content?.parts ?? []) {
            if (part.functionCall)
              calls.set(calls.size, { id: part.functionCall.id, name: part.functionCall.name })
            if (part.functionResponse)
              return
            if (!part.thought && typeof part.text === 'string')
              text += part.text
          }
          if (candidate.finishReason && candidate.finishReason !== 'STOP')
            return
          complete = candidate.finishReason === 'STOP'
          terminal = complete
        }
        else {
          if (complete)
            return
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string')
            text += event.delta
          if (json || event.type === 'response.completed') {
            const response = json ? event : event.response
            terminal = true
            for (const item of response?.output ?? []) {
              if (item.type === 'function_call')
                calls.set(calls.size, { id: item.call_id, name: item.name })
            }
            complete = response?.status === 'completed' && response.output?.every((item: { type: string }) => ['message', 'reasoning', 'function_call'].includes(item.type))
            if (json && complete) {
              for (const item of response.output) {
                if (item.type === 'message') {
                  for (const part of item.content) {
                    if (part.type === 'output_text' && typeof part.text === 'string')
                      text += part.text
                  }
                }
              }
            }
          }
        }
      }
      if (!complete || (cancelled && !terminal))
        return
      if (calls.size) {
        const requested = [...calls.values()]
        if (calls.size <= 64 && requested.every(call => typeof call.name === 'string' && call.name.length > 0 && call.name.length <= 128
          && ((protocol === 'gemini' && !call.id) || (typeof call.id === 'string' && call.id.length > 0 && call.id.length <= 256)))) {
          this.pending = requested
        }
        return
      }
      if (!text.trim())
        return

      // Chat saves literal text. ACT and other AIRI markers go to separate hooks.
      // Parse only after verifying the provider's final event, without executing hooks.
      let literal = ''
      const parser = useLlmmarkerParser({
        onLiteral(part) {
          literal += part
        },
      })
      await parser.consume(text)
      await parser.end()
      return literal.trim() ? literal : undefined
    }
    catch {
      return undefined
    }
  }
}

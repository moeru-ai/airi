import type { MemoryDelivery } from '../../../shared/eventa/memory'
import type { ProviderRoute } from './memory-host'

import { Buffer } from 'node:buffer'

import * as v from 'valibot'

const tokens = v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(32768)))
const wire = v.object({
  model: v.pipe(v.string(), v.regex(/^[\w.:/-]{1,160}$/iu)),
  stream: v.literal(true),
  max_tokens: tokens,
  max_completion_tokens: tokens,
  max_output_tokens: tokens,
})

/** Authorize only direct streaming requests. Prepare a separate text-only request for recall. */
export function providerRoute(input: MemoryDelivery) {
  try {
    const url = new URL(input.endpoint)
    if (url.username || url.password || url.search || url.hash || url.href !== input.endpoint
      || !['/v1/chat/completions', '/v1/responses'].includes(url.pathname)
      || typeof input.body !== 'string' || Buffer.byteLength(input.body) > 131072
      || typeof input.text !== 'string' || !input.text.trim() || Buffer.byteLength(input.text) > 4096) {
      return
    }
    const local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) >= 1024
    if (!local && url.origin !== 'https://api.openai.com')
      return
    const body = JSON.parse(input.body)
    const request = v.parse(wire, body)
    const entries = url.pathname === '/v1/responses' ? body.input : body.messages
    const last = Array.isArray(entries) ? entries.at(-1) : undefined
    const text = typeof last?.content === 'string'
      ? last.content
      : Array.isArray(last?.content)
        ? last.content.map((part: { type: string, text: string }) => ['input_text', 'text'].includes(part.type) ? part.text : '').join('')
        : ''
    const projected = text.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /u, '')
    if (last?.role !== 'user' || (projected !== input.text && !projected.startsWith(`${input.text}\n[Context]\n- system:airi-runtime-prompt: `)))
      return
    // The ordinary chat advertises built-ins on every request. Never give a
    // memory-bearing request tool authority, even when the model supports it.
    const defaults = v.array(v.object({
      type: v.literal('function'),
      function: v.object({ name: v.pipe(v.string(), v.nonEmpty()) }),
    }))
    const responseTools = v.array(v.object({ type: v.literal('function'), name: v.pipe(v.string(), v.nonEmpty()) }))
    const supported = url.pathname === '/v1/responses' ? responseTools : defaults
    const disclose = (!body.tools || v.is(supported, body.tools)) && !body.tool_choice && !body.functions && !body.function_call && !body.previous_response_id && !body.conversation
      && !body.background && !body.web_search_options && body.store !== true
    const route: ProviderRoute = {
      endpoint: url.href,
      model: request.model,
      provider: local ? 'openai-compatible' : 'openai',
      protocol: url.pathname === '/v1/responses' ? 'responses' : 'chat',
      tokenizer: 'bytes',
    }
    const reserve = Math.max(request.max_tokens ?? 0, request.max_completion_tokens ?? 0, request.max_output_tokens ?? 0) || 8192
    const candidate = JSON.stringify({ ...body, tools: undefined, parallel_tool_calls: undefined })
    return { route, reserve, disclose, candidate }
  }
  catch {
    return undefined
  }
}

/** Match the persisted assistant text against a complete, bounded provider response. */
export class ProviderCompletion {
  #chunks: Uint8Array[] = []
  #size = 0

  append(chunk: Uint8Array) {
    this.#size += chunk.length
    if (this.#size <= 262144)
      this.#chunks.push(chunk)
  }

  finish(protocol: ProviderRoute['protocol'], cancelled = false) {
    if (this.#size > 262144)
      return
    let text = ''
    let complete = false
    let terminal = false
    try {
      for (const line of Buffer.concat(this.#chunks).toString('utf8').split(/\r?\n/u)) {
        if (!line.startsWith('data:'))
          continue
        const data = line.slice(5).trim()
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
          if (choice.delta?.tool_calls || choice.delta?.function_call || choice.index !== 0 || complete)
            return
          if (typeof choice.delta?.content === 'string')
            text += choice.delta.content
          complete = choice.finish_reason === 'stop'
        }
        else {
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string')
            text += event.delta
          if (event.type === 'response.completed') {
            terminal = true
            complete = event.response?.status === 'completed' && event.response.output?.every((item: { type: string }) => item.type === 'message')
          }
        }
      }
      if (complete && (!cancelled || terminal) && text.trim())
        return text
    }
    catch {
      return undefined
    }
  }
}

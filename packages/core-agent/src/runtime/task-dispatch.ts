import type { Tool } from '@xsai/shared-chat'

import type { StreamOptions } from '../types/llm'

type ProviderFetch = (url: URL, init: RequestInit) => Promise<Response>

/** Track the actual local executor, not a tool offer or the provider's early cancellation result. */
export function trackLocalToolExecutors(tools: Tool[] | undefined, options: StreamOptions | undefined) {
  const guard = options?.contextDispatch
  if (!guard && !options?.onLocalToolStart)
    return tools
  return tools?.map((tool) => {
    if (typeof tool.execute !== 'function')
      return tool
    return {
      ...tool,
      execute: async (value, invocation) => {
        options?.abortSignal?.throwIfAborted()
        guard?.assertCurrent()
        const settled = guard ? guard.onEffectPossible?.() : options?.onLocalToolStart?.()
        try {
          return await tool.execute(value, invocation)
        }
        finally {
          settled?.()
        }
      },
    } satisfies Tool
  })
}

/** Wraps the actual SDK boundary without adding, replaying or granting any tool. */
export function createTaskDispatch(options: StreamOptions | undefined, protocol: 'chat-completions' | 'responses') {
  const configured = options?.contextDispatch
  if (!configured)
    return
  const guard = configured

  let expected: string | undefined
  let localExecutors = new Set<string>()
  let sdkToolsAvailable = false

  function expectPayload(items: unknown[], tools?: Tool[]) {
    options?.abortSignal?.throwIfAborted()
    guard.assertCurrent()
    expected = JSON.stringify(items)
    sdkToolsAvailable = Boolean(tools?.length)
    localExecutors = new Set(tools?.flatMap(tool => typeof tool.execute === 'function' ? [tool.function.name] : []))
  }

  function fetch(fetcher: ProviderFetch = globalThis.fetch): ProviderFetch {
    return (url, init) => {
      options?.abortSignal?.throwIfAborted()
      guard.assertCurrent()
      const payload = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      const items = payload?.[protocol === 'responses' ? 'input' : 'messages']
      if (!expected || !Array.isArray(items) || JSON.stringify(items) !== expected
        || ['conversation', 'conversation_id', 'previous_response_id', 'thread_id'].some(key => Object.hasOwn(payload, key))
        || (protocol === 'responses' && payload.store !== false)) {
        throw new Error('Final provider payload does not match a stateless task working set')
      }
      if (protocol === 'responses' && items.some(item => item?.type === 'item_reference'))
        throw new Error('A task working set cannot dispatch a provider-stored item reference')
      const tools: unknown = payload.tools
      guard.onDispatch?.(sdkToolsAvailable || (Array.isArray(tools) && tools.length > 0))
      if (tools !== undefined && (!Array.isArray(tools) || tools.some(tool => tool?.type !== 'function'
        || !localExecutors.has(protocol === 'responses' ? tool.name : tool.function?.name)))) {
        throw new Error('Task working sets can dispatch only locally managed tools')
      }
      return fetcher(url, init)
    }
  }

  return { expectPayload, fetch }
}

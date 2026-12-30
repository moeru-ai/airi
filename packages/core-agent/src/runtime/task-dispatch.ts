import type { ExecutableTool, LanguageModel, Message, Tool } from '@xsai/text'

import type { StreamOptions } from '../types/llm'

function isExecutable(tool: Tool): tool is ExecutableTool {
  return typeof (tool as Partial<ExecutableTool>).execute === 'function'
}

/** Track the actual local executor, not a tool offer or the provider's early cancellation result. */
export function trackLocalToolExecutors(tools: Tool[] | undefined, options: StreamOptions | undefined) {
  const guard = options?.contextDispatch
  if (!guard && !options?.onLocalToolStart && !options?.approveLocalTool)
    return tools
  return tools?.map((tool) => {
    if (!isExecutable(tool))
      return tool
    return {
      ...tool,
      execute: async (value, invocation) => {
        options?.abortSignal?.throwIfAborted()
        guard?.assertCurrent()
        if (options?.approveLocalTool) {
          if (!await options.approveLocalTool(tool.name, value))
            throw new Error('Local tool execution declined')
          options.abortSignal?.throwIfAborted()
          guard?.assertCurrent()
        }
        const settled = guard ? guard.onEffectPossible?.() : options?.onLocalToolStart?.()
        try {
          return await tool.execute(value, invocation)
        }
        finally {
          settled?.()
        }
      },
    } satisfies ExecutableTool
  })
}

/**
 * Wraps the xsAI language model boundary without adding, replaying or granting any tool.
 *
 * xsAI v1 builds the wire request from these options in one deterministic step, and its Responses adapter
 * has no server-side continuation option. So this check covers the same stateless guarantee as the wire payload.
 */
export function createTaskDispatch(options: StreamOptions | undefined) {
  const configured = options?.contextDispatch
  if (!configured)
    return
  const guard = configured

  let expected: string | undefined

  function expectInput(input: Message[]) {
    options?.abortSignal?.throwIfAborted()
    guard.assertCurrent()
    expected = JSON.stringify(input)
  }

  function wrap(model: LanguageModel): LanguageModel {
    return (modelOptions) => {
      options?.abortSignal?.throwIfAborted()
      guard.assertCurrent()
      const responses = modelOptions.providerOptions?.responses
      if (!expected || !Array.isArray(modelOptions.input) || JSON.stringify(modelOptions.input) !== expected
        || (responses && responses.store !== false)) {
        throw new Error('Final provider request does not match a stateless task working set')
      }
      const tools = modelOptions.tools ?? []
      const hostedTools = responses?.tools ?? []
      guard.onDispatch?.(tools.length > 0 || hostedTools.length > 0)
      if (hostedTools.length > 0 || !tools.every(isExecutable))
        throw new Error('Task working sets can dispatch only locally managed tools')
      return model(modelOptions)
    }
  }

  return { expectInput, wrap }
}

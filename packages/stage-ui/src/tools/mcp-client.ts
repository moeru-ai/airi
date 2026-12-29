import type { ToolExecuteOptions } from '@xsai/text'

import type { ToolAttributionContext } from '../types/chat'
import type { McpToolDescriptor } from '../types/mcp'

import { errorMessageFrom } from '@moeru/std'

export type { McpToolDescriptor } from '../types/mcp'

export interface McpCallToolPayload {
  /** Exact descriptor name in `<serverName>::<toolName>` format. */
  name: string
  arguments?: Record<string, unknown>
}

/** Application execution context. It is separate from the model-facing MCP argument JSON. */
export interface McpExecutionOptions extends ToolExecuteOptions {
  attribution?: ToolAttributionContext & { toolCallId?: string }
}

export type McpDispatchOutcome = 'response_received' | 'failed_before_dispatch' | 'outcome_unknown'

export interface McpCallToolResult {
  content?: Array<Record<string, unknown>>
  structuredContent?: Record<string, unknown>
  toolResult?: unknown
  isError?: boolean
  /** `outcome_unknown` means that the call can have produced an external side effect. */
  dispatchOutcome?: McpDispatchOutcome
}

/**
 * Transport contract for MCP tool discovery and invocation.
 *
 * The Host enforces tool availability and permission on each `callTool`.
 * Do not retry `callTool` when the outcome is unknown, because it can produce side effects.
 */
export interface McpToolRuntime {
  listTools: (name?: string) => Promise<McpToolDescriptor[]>
  callTool: (payload: McpCallToolPayload, options?: McpExecutionOptions) => Promise<McpCallToolResult>
}

export type McpDiscoveryResult
  = | { ok: true, tools: McpToolDescriptor[] }
    | { ok: false, reason: 'unavailable', name: string }
    | { ok: false, reason: 'empty' }
    | { ok: false, reason: 'failed', message: string }

function callErrorResult(dispatchOutcome: McpDispatchOutcome, error: unknown): McpCallToolResult {
  return {
    dispatchOutcome,
    isError: true,
    content: [{ type: 'text', text: errorMessageFrom(error) ?? 'Unknown error.' }],
  }
}

export class McpToolClient {
  private readonly runtime: McpToolRuntime

  constructor(runtime: McpToolRuntime) {
    this.runtime = runtime
  }

  async discover(name?: string, predicate?: (descriptor: McpToolDescriptor) => boolean): Promise<McpDiscoveryResult> {
    try {
      const listed = (await this.runtime.listTools(name))
        .filter(tool => tool.exposure !== 'disabled')
      const tools = predicate ? listed.filter(predicate) : listed
      if (name) {
        const selected = tools.find(tool => tool.name === name)
        if (selected)
          return { ok: true, tools: [selected] }
        return { ok: false, reason: 'unavailable', name }
      }
      if (tools.length === 0)
        return { ok: false, reason: 'empty' }

      return { ok: true, tools }
    }
    catch (error) {
      return { ok: false, reason: 'failed', message: errorMessageFrom(error) ?? 'Unknown error.' }
    }
  }

  async invoke(payload: McpCallToolPayload, options?: McpExecutionOptions): Promise<McpCallToolResult> {
    if (options?.signal?.aborted)
      return callErrorResult('failed_before_dispatch', options.signal.reason)

    try {
      return await this.runtime.callTool(payload, options)
    }
    catch (error) {
      // Cancellation can hide the reply after the Host sends the action.
      return callErrorResult('outcome_unknown', error)
    }
  }
}

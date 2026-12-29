import type { StreamOptions } from '@proj-airi/core-agent'
import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type { ExecutableTool, Tool } from '@xsai/text'

import type { ToolAttributionContext } from '../../../types/chat'
import type { DescribeToolImage } from './tool-images'

import { createSparkCommandTool } from '@proj-airi/core-agent/agents/spark-command'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { uniqBy } from 'es-toolkit'

import { createWebSearchTools, mcp } from '../../../tools'
import { ASK_QUESTIONS_TOOL_NAME } from '../../../tools/ask-questions'
import { CARD_EVENT_TOOL_NAME } from '../../../tools/card-event'
import { LIST_TIMERS_TOOL_NAME, STOP_TIMER_TOOL_NAME } from '../../../tools/card-timers'
import { DRAW_CARD_TOOL_NAME } from '../../../tools/draw-card'
import { JUDGE_RECIPE_TOOL_NAME } from '../../../tools/judge-recipe'
import { CHANGE_GENERAL_MEMORY_TOOL_NAME, FORGET_MEMORY_TOOL_NAME, READ_MEMORY_TOOL_NAME, SHARE_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME } from '../../../tools/memory'
import { PROPOSE_RECIPE_TOOL_NAME, READ_RECIPE_TOOL_NAME } from '../../../tools/propose-recipe'
import { SEARCH_ICONS_TOOL_NAME } from '../../../tools/search-icons'
import { SHOW_PART_TOOL_NAME } from '../../../tools/show-part'
import { USE_RECIPE_TOOL_NAME } from '../../../tools/use-recipe'
import { WAKE_WORDS_TOOL_NAME } from '../../../tools/wake-words'
import { useModsServerChannelStore } from '../../mods/api/channel-server'
import { useWebSearchStore } from '../../modules/web-search'
import { withCallSummary } from './tool-call-summary'
import { withDescribedImages } from './tool-images'
import { useLlmToolsStore } from './tools'

// The chat adds these to a turn itself. Never load runtime registrations, MCP or search to build this list.
const localTools = new Set<string>([
  READ_MEMORY_TOOL_NAME,
  WRITE_MEMORY_TOOL_NAME,
  FORGET_MEMORY_TOOL_NAME,
  SHARE_MEMORY_TOOL_NAME,
  CHANGE_GENERAL_MEMORY_TOOL_NAME,
  WAKE_WORDS_TOOL_NAME,
  ASK_QUESTIONS_TOOL_NAME,
  DRAW_CARD_TOOL_NAME,
  SEARCH_ICONS_TOOL_NAME,
  PROPOSE_RECIPE_TOOL_NAME,
  READ_RECIPE_TOOL_NAME,
  USE_RECIPE_TOOL_NAME,
  JUDGE_RECIPE_TOOL_NAME,
  SHOW_PART_TOOL_NAME,
  CARD_EVENT_TOOL_NAME,
  LIST_TIMERS_TOOL_NAME,
  STOP_TIMER_TOOL_NAME,
])

type ToolSource = Tool[] | (() => Promise<Tool[]>)

/**
 * Overrides for resolving the complete LLM-visible tool list.
 *
 * Production callers normally pass only {@link customTools}; tests can inject
 * every source to exercise merge and precedence policy without real stores.
 */
export interface ResolveLlmToolsOptions {
  /**
   * MCP-backed built-in tools.
   *
   * @default mcp()
   */
  builtInTools?: ToolSource
  /**
   * Spark command tools. Supplying this also avoids creating the mods server
   * channel store.
   *
   * @default createSparkCommandTool(...)
   */
  sparkCommandTools?: ToolSource
  /**
   * Web search tools. Supplying this also avoids reading the web-search module
   * store. By default the tool is included only when the selected service's API key is
   * configured (a keyless search can only error).
   *
   * @default gated on useWebSearchStore().configured
   */
  webSearchTools?: ToolSource
  /**
   * Request-scoped tools from {@link StreamOptions.tools}. These are ordered
   * before active runtime tools so runtime registrations can intentionally
   * override a request tool with the same name.
   */
  customTools?: StreamOptions['tools']
  /**
   * Runtime-registered tools currently active in the LLM tool store. Supplying
   * this also avoids creating the LLM tool store.
   *
   * @default useLlmToolsStore().activeTools
   */
  activeTools?: Tool[]
  /**
   * Reads the images in tool results for a chat model that cannot see them.
   * Every resolved tool, MCP tools included, returns text in place of images.
   *
   * @default images stay in tool results
   */
  describeImage?: DescribeToolImage
  /**
   * Request-level invocation attribution context.
   * Bound to tools in the request's execution closure.
   */
  attribution?: ToolAttributionContext
}

/**
 * Reads the provider-visible name from a tool.
 */
export function toolNameFrom(tool: Tool): string | undefined {
  // TODO: Remove the v0 `function.name` shape once every tool source passes @xsai/text tools.
  const candidate = tool as Tool & {
    function?: {
      name?: string
    }
  }

  return candidate.name ?? candidate.function?.name
}

async function resolveToolSource(source: ToolSource): Promise<Tool[]> {
  return typeof source === 'function' ? await source() : source
}

async function resolveCustomTools(customTools: StreamOptions['tools']): Promise<Tool[]> {
  if (typeof customTools === 'function')
    return await customTools() ?? []

  return customTools ?? []
}

async function resolveActiveTools(activeTools?: Tool[]): Promise<Tool[]> {
  if (activeTools != null)
    return activeTools

  return useLlmToolsStore().activeTools
}

async function resolveSparkCommandTools(sparkCommandTools?: ToolSource): Promise<Tool[]> {
  if (sparkCommandTools != null)
    return resolveToolSource(sparkCommandTools)

  const modsServerChannelStore = useModsServerChannelStore()
  const sendSparkCommand = (command: WebSocketEvents['spark:command']) => {
    // TODO(@nekomeowww): instruct the LLM what a destination is. It hallucinates them, so drop
    // the value and broadcast.
    //
    // NOTICE:
    // An explicit empty `destinations` array reaches no peer since a5d45bdd7 (#1635). Delete the
    // field to broadcast. Emptying it dropped every spark:command for five months.
    // Removal: route on real names from `registry:modules:sync`.
    delete command.destinations

    modsServerChannelStore.send({
      type: 'spark:command',
      data: command,
    })
  }

  return createSparkCommandTool({ sendSparkCommand })
}

async function resolveWebSearchTools(webSearchTools?: ToolSource): Promise<Tool[]> {
  if (webSearchTools != null)
    return resolveToolSource(webSearchTools)

  const webSearchStore = useWebSearchStore()
  // A keyless search can only ever error, so omit the tool until configured.
  if (!webSearchStore.configured)
    return []

  // Match the trimmed key used by the configuration gate.
  return createWebSearchTools({ provider: webSearchStore.provider, apiKey: webSearchStore.activeApiKey.trim() })
}

/**
 * Binds request-level provenance (sessionId, turnId) into the tool's execution closure,
 * merging the actual model call id from execution options at runtime.
 */
function withToolAttribution(tool: Tool, attribution?: ToolAttributionContext): Tool {
  const execute = (tool as ExecutableTool).execute
  if (!attribution || !execute)
    return tool

  const request = { ...attribution }
  const wrapped: ExecutableTool = {
    ...(tool as ExecutableTool),
    execute: (input, options) => {
      const mergedOptions = {
        ...options,
        callId: options?.callId ?? '',
        attribution: {
          sessionId: request.sessionId,
          turnId: request.turnId,
          toolCallId: options?.callId,
        },
      }
      return execute(input, mergedOptions)
    },
  }
  return wrapped
}

/**
 * Resolves every tool visible to an LLM request.
 *
 * Runtime tools are placed last before de-duplication. The reverse/uniq/reverse
 * pass preserves the existing stable order while letting later runtime
 * registrations win when names collide with built-in or custom tools.
 *
 * Every tool asks the model for a summary of each call. See {@link withCallSummary}.
 */
export async function resolveLlmTools(options: ResolveLlmToolsOptions = {}): Promise<ExecutableTool[]> {
  const localOnly = isCustomProvidersDisabled()
  const activeTools = localOnly ? [] : await resolveActiveTools(options.activeTools)
  const [
    builtInTools,
    sparkCommandTools,
    webSearchTools,
    customTools,
  ] = await Promise.all([
    localOnly ? [] : resolveToolSource(options.builtInTools ?? mcp),
    localOnly ? [] : resolveSparkCommandTools(options.sparkCommandTools),
    localOnly ? [] : resolveWebSearchTools(options.webSearchTools),
    resolveCustomTools(options.customTools),
  ])

  const tools = uniqBy(
    [
      ...builtInTools,
      ...sparkCommandTools,
      ...webSearchTools,
      ...customTools.filter((tool) => {
        if (!localOnly)
          return true
        const name = toolNameFrom(tool)
        return name && (localTools.has(name) || name.startsWith('recipe_'))
      }),
      ...activeTools,
    ].toReversed(),
    tool => toolNameFrom(tool) ?? tool,
  ).toReversed().map(tool => withToolAttribution(tool, options.attribution)).map(withCallSummary)

  const describeImage = options.describeImage
  return (describeImage ? tools.map(tool => withDescribedImages(tool as ExecutableTool, describeImage)) : tools) as ExecutableTool[]
}

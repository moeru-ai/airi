import type { StreamOptions } from '@proj-airi/core-agent'
import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type { ExecutableTool, Tool } from '@xsai/text'

import type { ToolAttributionContext } from '../../../types/chat'
import type { DescribeToolImage } from './tool-images'

import { createSparkCommandTool } from '@proj-airi/core-agent/agents/spark-command'
import { uniqBy } from 'es-toolkit'
import { getActivePinia } from 'pinia'

import { COMPOSIO_FLAG } from '../../../libs/feature-flags'
import { createComposioConnectTool, createComposioTools, createWebSearchTools, mcp } from '../../../tools'
import { useAuthStore } from '../../auth'
import { useFeatureFlagsStore } from '../../feature-flags'
import { useModsServerChannelStore } from '../../mods/api/channel-server'
import { useComposioStore } from '../../modules/composio'
import { useWebSearchStore } from '../../modules/web-search'
import { withCallSummary } from './tool-call-summary'
import { withDescribedImages } from './tool-images'
import { useLlmToolsStore } from './tools'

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
   * Composio Cloud personal assistant tools. Supplying this also avoids reading
   * the Composio module store. By default tools mount only when the rollout
   * feature flag is enabled, the user is signed in, and at least one app is
   * connected.
   *
   * @default gated on useComposioStore().configured
   */
  composioTools?: ToolSource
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

async function resolveComposioTools(composioTools?: ToolSource): Promise<Tool[]> {
  if (composioTools != null)
    return resolveToolSource(composioTools)

  // Standalone callers without an active Pinia (for example focused unit tests)
  // have no configured Composio module state.
  if (!getActivePinia())
    return []

  if (!useAuthStore().isAuthenticated || !useFeatureFlagsStore().isEnabled(COMPOSIO_FLAG.key))
    return []

  const composioStore = useComposioStore()
  await composioStore.ensureLoaded()
  if (!composioStore.serviceReady)
    return []

  if (!composioStore.configured) {
    return [await createComposioConnectTool({
      findToolkit: slug => composioStore.findToolkitForAgent(slug),
    })]
  }

  return createComposioTools({
    listConnectedApps: search => composioStore.listConnectedAppsForAgent(search),
    searchTools: (params, signal) => composioStore.searchTools(params, signal),
    executeTool: (params, signal) => composioStore.executeTool(params, signal),
    findToolkit: slug => composioStore.findToolkitForAgent(slug),
  })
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
  const activeTools = await resolveActiveTools(options.activeTools)
  const [
    builtInTools,
    sparkCommandTools,
    webSearchTools,
    composioTools,
    customTools,
  ] = await Promise.all([
    resolveToolSource(options.builtInTools ?? mcp),
    resolveSparkCommandTools(options.sparkCommandTools),
    resolveWebSearchTools(options.webSearchTools),
    resolveComposioTools(options.composioTools),
    resolveCustomTools(options.customTools),
  ])

  const tools = uniqBy(
    [
      ...builtInTools,
      ...sparkCommandTools,
      ...webSearchTools,
      ...composioTools,
      ...customTools,
      ...activeTools,
    ].toReversed(),
    tool => toolNameFrom(tool) ?? tool,
  ).toReversed().map(tool => withToolAttribution(tool, options.attribution)).map(withCallSummary)

  const describeImage = options.describeImage
  return (describeImage ? tools.map(tool => withDescribedImages(tool as ExecutableTool, describeImage)) : tools) as ExecutableTool[]
}

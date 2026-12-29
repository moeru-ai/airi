import type { JSONSchema7, Tool, ExecutableTool as XsaiExecutableTool } from '@xsai/text'
import type {} from 'pinia-plugin-synced'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** A serializable tool definition shared between application contexts. */
export interface ToolDefinition extends Omit<Tool, 'execute'> {
  /** A stable application id. This id does not need to match the model-facing name. */
  id: string
  /** Includes this tool when a request does not select it explicitly. */
  defaultActive?: boolean
  /** Requires selection on each request; history and default activation cannot grant access. */
  requiresExplicitSelection?: boolean
  /**
   * The icon that the chat shows on each call of this tool. The tool's owner declares it where it registers the tool.
   * Use a value of `TOOL_ICONS` from `tools/icons`, where UnoCSS can find the class. Without it, the chat picks a default.
   */
  icon?: string
}

/** A tool definition with the executor that is available in the current runtime. */
export interface ExecutableTool extends XsaiExecutableTool {
  /** A stable application id. This id does not need to match the model-facing name. */
  id: string
  /** Includes this tool when a request does not select it explicitly. */
  defaultActive?: boolean
  /** Requires selection on each request; history and default activation cannot grant access. */
  requiresExplicitSelection?: boolean
  /**
   * The icon that the chat shows on each call of this tool. The tool's owner declares it where it registers the tool.
   * Use a value of `TOOL_ICONS` from `tools/icons`, where UnoCSS can find the class. Without it, the chat picks a default.
   */
  icon?: string
}

// TODO: Remove the v0 tool shape once every producer and synced definition uses @xsai/text tools.
// Older synced state carries `function: { name, description, parameters }` instead of the v1 fields.
function legacyFunctionOf(value: unknown): { description?: string, name?: string, parameters?: unknown, strict?: boolean } | undefined {
  if (typeof value !== 'object' || value === null || !('function' in value))
    return undefined
  const legacy = (value as { function?: unknown }).function
  return typeof legacy === 'object' && legacy !== null
    ? legacy as { description?: string, name?: string, parameters?: unknown, strict?: boolean }
    : undefined
}

function toolNameOf(value: unknown): string | undefined {
  const legacy = legacyFunctionOf(value)
  if (legacy?.name)
    return legacy.name
  return typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string'
    ? value.name
    : undefined
}

function unavailableToolResult(name: string) {
  return `Tool "${name}" is not available now.`
}

/**
 * Stores serializable tool definitions and leader-local executors.
 *
 * The Pinia state contains definitions only. Call {@link addTools} from an
 * action that already runs in the elected leader. The executor map never
 * enters synchronized state.
 */
export const useLlmToolsStore = defineStore('llm-tools', () => {
  const tools = ref<ToolDefinition[]>([])
  const executors = new Map<string, XsaiExecutableTool['execute']>()

  function executableToolFrom(definition: ToolDefinition): XsaiExecutableTool {
    const execute = executors.get(definition.id)
      ?? (() => unavailableToolResult(toolNameOf(definition) ?? definition.id))
    // TODO: Remove the v0 function shape once synced definitions only carry v1 fields.
    const legacy = legacyFunctionOf(definition)
    const schema = definition.inputSchema?.schema ?? legacy?.parameters as JSONSchema7 | undefined

    return {
      name: toolNameOf(definition) ?? '',
      description: definition.description ?? legacy?.description,
      inputSchema: { schema: schema ?? { type: 'object', properties: {} } as JSONSchema7 },
      strict: definition.strict ?? legacy?.strict,
      ...(definition.outputSchema ? { outputSchema: { schema: definition.outputSchema.schema } } : {}),
      execute,
    }
  }

  const activeTools = computed<XsaiExecutableTool[]>(() => tools.value
    .filter(tool => tool.defaultActive !== false && !tool.requiresExplicitSelection)
    .map(executableToolFrom))

  /** Resolves registered tools in the requested model-facing name order. */
  function getToolsByNames(...names: string[]): XsaiExecutableTool[] {
    if (isCustomProvidersDisabled())
      return []
    return names.flatMap((name) => {
      const definition = tools.value.findLast(tool => toolNameOf(tool) === name)
      return definition ? [executableToolFrom(definition)] : []
    })
  }

  /** Adds tools or replaces existing tools that have the same application id. */
  function addTools(...nextTools: ExecutableTool[]) {
    const definitions = [...tools.value]

    for (const tool of nextTools) {
      // TODO: Remove the v0 function shape once every producer passes @xsai/text tools.
      const legacy = legacyFunctionOf(tool)
      const definition = structuredClone<ToolDefinition>({
        id: tool.id,
        name: tool.name ?? legacy?.name ?? '',
        description: tool.description ?? legacy?.description,
        inputSchema: { schema: (tool.inputSchema?.schema ?? legacy?.parameters ?? { type: 'object', properties: {} }) as JSONSchema7 },
        strict: tool.strict ?? legacy?.strict,
        ...(tool.outputSchema ? { outputSchema: { schema: tool.outputSchema.schema } } : {}),
        ...(tool.defaultActive === undefined ? {} : { defaultActive: tool.defaultActive }),
        ...(tool.requiresExplicitSelection === undefined ? {} : { requiresExplicitSelection: tool.requiresExplicitSelection }),
        ...(tool.icon === undefined ? {} : { icon: tool.icon }),
      })
      const existingIndex = definitions.findIndex(item => item.id === tool.id)

      executors.set(tool.id, tool.execute)
      if (existingIndex >= 0) {
        definitions[existingIndex] = definition
        continue
      }

      definitions.push(definition)
    }

    tools.value = definitions
  }

  /** Removes one tool definition and its local executor. */
  function removeToolById(id: string) {
    removeToolsByIds(id)
  }

  /** Removes tool definitions and their local executors. */
  function removeToolsByIds(...ids: string[]) {
    if (ids.length === 0)
      return

    const idSet = new Set(ids)
    for (const id of idSet)
      executors.delete(id)

    tools.value = tools.value.filter(tool => !idSet.has(tool.id))
  }

  return {
    activeTools,
    addTools,
    getToolsByNames,
    removeToolById,
    removeToolsByIds,
    tools,
  }
}, {
  synced: {
    state: true,
  },
})

import type { ChatRequestInput } from '@proj-airi/stage-shared/chat-request'
import type { McpToolRuntime } from '@proj-airi/stage-ui/tools/mcp'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'
import { getSpeechBusContext, voiceGenerationEnded } from '@proj-airi/stage-ui/services/speech/bus'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { createMcpTools } from '@proj-airi/stage-ui/tools/mcp'
import { onScopeDispose } from 'vue'

import { electronMcpCallTool, electronMcpGetRuntimeStatus, electronMcpListTools } from '../../../shared/eventa'
import { chatRequestCancel, chatRequestFinish, chatRequestRegister } from '../../../shared/eventa/terminal-approval'

export const mcpToolIdPrefix = 'mcp:'

/** Stage owns admission and execution. */
export function useMcpRuntime() {
  const chat = useChatStore()
  const recipes = useRecipesStore()
  const llmToolsStore = useLlmToolsStore()
  const listMcpTools = useElectronEventaInvoke(electronMcpListTools)
  const getRuntimeStatus = useElectronEventaInvoke(electronMcpGetRuntimeStatus)
  const callMcpTool = useElectronEventaInvoke(electronMcpCallTool)
  const registerRequest = useElectronEventaInvoke(chatRequestRegister)
  const finishRequest = useElectronEventaInvoke(chatRequestFinish)
  const cancelRequest = useElectronEventaInvoke(chatRequestCancel)

  const requests = new Map<string, string>()
  const cancellations = new WeakMap<AbortSignal, Set<string>>()
  const keyOf = (sessionId: string, turnId?: string) => JSON.stringify([sessionId, turnId])
  let refreshGeneration = 0

  async function admit(input: ChatRequestInput) {
    try {
      const { requestId } = await registerRequest(input)
      if (requestId)
        requests.set(keyOf(input.sessionId, input.turnId), requestId)
    }
    catch (error) {
      // Main rejects controlled tools without a request ID. Other tools can still run.
      console.warn('[MCP] Failed to register a Terminal request:', errorMessageFrom(error))
    }
  }

  const stopBeforeSend = chat.onBeforeSend(async (text, context) => {
    const { sessionId, turnId, message } = context
    // A card wrote the text of this turn, with a report or for the owner's press. The Host asks for each of its actions,
    // except on the lanes where the owner let the cards of that recipe keep the mode of the session.
    const card = message.role === 'user' ? message.sentByCard : undefined
    const keeps = card ? recipes.recipes.find(recipe => recipe.id === card.recipeId)?.keepsSessionMode : undefined
    await admit({ sessionId, turnId, text, ...(card ? { origin: { kind: 'card' as const, recipeId: card.recipeId, ...(keeps?.length ? { keeps: [...keeps] } : {}) } } : {}) })
  })
  // A rerun needs a separate request. It has no new user submission.
  const stopToolCallRerun = chat.onToolCallRerun(async ({ sessionId, turnId, toolName }) => {
    if (llmToolsStore.tools.some(tool => tool.id === `${mcpToolIdPrefix}${toolName}`))
      await admit({ sessionId, turnId, text: '' })
  })

  async function close(sessionId: string, turnId: string, finished: boolean) {
    const key = keyOf(sessionId, turnId)
    const requestId = requests.get(key)
    if (!requestId)
      return
    requests.delete(key)
    try {
      if (!finished) {
        await cancelRequest({ requestId })
        return
      }
      await finishRequest({ requestId })
    }
    catch (error) {
      console.warn('[MCP] Failed to close a Host request:', errorMessageFrom(error))
    }
  }
  const stopToolCallRerunEnd = chat.onToolCallRerunEnd(({ sessionId, turnId }) => close(sessionId, turnId, true))
  const stopEnded = getSpeechBusContext().on(voiceGenerationEnded, ({ body }) => {
    if (body)
      void close(body.sessionId, body.turnId, body.status === 'finished')
  })
  onScopeDispose(() => {
    stopBeforeSend()
    cancelDiscovery()
    stopToolCallRerun()
    stopToolCallRerunEnd()
    stopEnded()
    for (const requestId of requests.values())
      void cancelRequest({ requestId }).catch(() => {})
    requests.clear()
  })

  /** A discovery that still runs returns nothing. */
  function cancelDiscovery() {
    refreshGeneration++
  }

  const callTool: McpToolRuntime['callTool'] = async (payload, options) => {
    const attribution = options?.attribution
    const requestId = attribution ? requests.get(keyOf(attribution.sessionId, attribution.turnId)) : undefined
    const signal = options?.signal
    if (requestId && signal) {
      if (signal.aborted) {
        await cancelRequest({ requestId })
        signal.throwIfAborted()
      }
      let bound = cancellations.get(signal)
      if (!bound) {
        bound = new Set()
        cancellations.set(signal, bound)
      }
      if (!bound.has(requestId)) {
        bound.add(requestId)
        signal.addEventListener('abort', () => {
          void cancelRequest({ requestId }).catch(() => {})
        }, { once: true })
      }
    }
    return callMcpTool({ ...payload, requestId, attribution }, { signal })
  }

  async function discover() {
    const generation = ++refreshGeneration
    const [status, catalog] = await Promise.all([
      getRuntimeStatus().catch(() => undefined),
      listMcpTools({}).catch(() => undefined),
    ])
    const servers = status?.servers.filter(server => server.state === 'running').map(server => server.name)
    const proxyServers = [...new Set([
      ...(servers ?? []),
      ...(catalog?.map(tool => tool.serverName) ?? []),
    ])].filter(serverName => serverName !== bundledTerminalServerName)
    const tools = await createMcpTools({
      listTools: name => listMcpTools(name === undefined ? undefined : { name }),
      callTool,
    }, {
      servers,
      direct: catalog,
      proxyServers,
      proxy: proxyServers.length ? 'active' : 'none',
    })
    if (generation === refreshGeneration)
      return { tools, connected: Boolean(servers?.length || catalog?.length) }
  }

  return { discover, cancelDiscovery }
}

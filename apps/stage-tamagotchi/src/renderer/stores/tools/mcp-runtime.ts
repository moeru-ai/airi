import type { ChatRequestInput } from '@proj-airi/stage-shared/chat-request'
import type { McpToolRuntime } from '@proj-airi/stage-ui/tools/mcp'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'
import { getSpeechBusContext, voiceGenerationEnded } from '@proj-airi/stage-ui/services/speech/bus'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { createLiveComputerUseReceipts } from '@proj-airi/stage-ui/stores/live-computer-use-receipts'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { createMcpTools } from '@proj-airi/stage-ui/tools/mcp'
import { onScopeDispose } from 'vue'

import * as v from 'valibot'

import { electronMcpCallTool, electronMcpGetRuntimeStatus, electronMcpListTools } from '../../../shared/eventa'
import { chatDeliveryChanged, chatRequestCancel, chatRequestFinish, chatRequestRegister, chatRequestRevokeDelivery } from '../../../shared/eventa/terminal-approval'

export const mcpToolIdPrefix = 'mcp:'

/** Stage owns admission and execution. Chat windows receive only the Host's live delivery events. */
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
  const revokeDelivery = useElectronEventaInvoke(chatRequestRevokeDelivery)
  const deliveries = createLiveComputerUseReceipts((requestId) => {
    void revokeDelivery({ requestId }).catch(error => console.warn('[MCP] Failed to revoke a receipt:', errorMessageFrom(error)))
  })
  const stopDelivery = useElectronEventaContext().value.on(chatDeliveryChanged, ({ body }) => {
    if (!body)
      return
    if ('calls' in body)
      deliveries.follow(body, () => chat.getSessionMessagesIfLoaded(body.sessionId))
    else
      deliveries.forget(body.requestId)
  })

  const requests = new Map<string, string>()
  const cancellations = new WeakMap<AbortSignal, Set<string>>()
  const keyOf = (sessionId: string, turnId?: string) => JSON.stringify([sessionId, turnId])
  let refreshGeneration = 0

  async function admit(input: ChatRequestInput) {
    try {
      const { requestId } = await registerRequest(input)
      if (requestId)
        requests.set(keyOf(input.sessionId, input.turnId), requestId)
      return requestId
    }
    catch (error) {
      // Main rejects controlled tools without a request ID. Other tools can still run.
      console.warn('[MCP] Failed to register a Terminal request:', errorMessageFrom(error))
    }
  }

  const stopBeforeSend = chat.onBeforeSend(async (text, context) => {
    const { sessionId, turnId, message } = context
    deliveries.clear(sessionId)
    // A card wrote the text of this turn, with a report or for the owner's press. The Host asks for each of its actions,
    // except on the lanes where the owner let the cards of that recipe keep the mode of the session.
    const card = message.role === 'user' ? message.sentByCard : undefined
    const keeps = card ? recipes.recipes.find(recipe => recipe.id === card.recipeId)?.keepsSessionMode : undefined
    const requestId = await admit({ sessionId, turnId, text, ...(card ? { origin: { kind: 'card' as const, recipeId: card.recipeId, ...(keeps?.length ? { keeps: [...keeps] } : {}) } } : {}) })
    if (requestId)
      deliveries.begin(context, requestId)
  })
  const stopAssistant = chat.onAssistantMessage(async (message, _, context) => {
    const requestId = requests.get(keyOf(context.sessionId, context.turnId))
    if (requestId) {
      try {
        deliveries.bind(requestId, context, message, () => chat.getSessionMessagesIfLoaded(context.sessionId))
      }
      catch {
        // A malformed or no longer available local reply cannot fail an otherwise completed generation.
        deliveries.clear(context.sessionId)
      }
    }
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
    const delivery = deliveries.end(sessionId, requestId, finished)
    try {
      if (!finished) {
        await cancelRequest({ requestId })
        return
      }
      const confirmed = await finishRequest({ requestId, delivery })
      if (delivery && confirmed === true)
        deliveries.confirm(delivery)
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
    stopDelivery()
    stopBeforeSend()
    stopAssistant()
    reset()
    stopToolCallRerun()
    stopToolCallRerunEnd()
    stopEnded()
    for (const requestId of requests.values())
      void cancelRequest({ requestId }).catch(() => {})
    requests.clear()
  })

  function reset() {
    refreshGeneration++
    deliveries.reset()
  }

  function executor(action: string | undefined, generation: number): McpToolRuntime['callTool'] {
    return async (payload, options) => {
      const attribution = options?.attribution
      const requestId = attribution ? requests.get(keyOf(attribution.sessionId, attribution.turnId)) : undefined
      const signal = options?.abortSignal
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
            if (attribution)
              deliveries.end(attribution.sessionId, requestId, false)
            void cancelRequest({ requestId }).catch(() => {})
          }, { once: true })
        }
      }
      // Strip the private Eventa field on every route before xsAI sees either the envelope or its image parts.
      const receive = payload.name === action && generation === refreshGeneration ? deliveries.reserve(requestId, attribution) : undefined
      const { rendererReceipt, ...result } = await callMcpTool({ ...payload, requestId, attribution }, { signal })
      if (receive && requestId && attribution && rendererReceipt && generation === refreshGeneration && !signal?.aborted
        && requests.get(keyOf(attribution.sessionId, attribution.turnId)) === requestId
        && rendererReceipt.requestId === requestId && rendererReceipt.sessionId === attribution.sessionId
        && rendererReceipt.turnId === attribution.turnId && rendererReceipt.toolCallId === attribution.toolCallId
        && options?.toolCallId === attribution.toolCallId && rendererReceipt.executionId
        && result.dispatchOutcome === 'response_received' && !result.isError
        && result.content?.length
        && v.safeParse(v.object({ status: v.literal('executed'), execution: v.object({ executionId: v.literal(rendererReceipt.executionId) }) }), result.structuredContent).success) {
        receive(rendererReceipt.executionId, result.content.some(part => part.type === 'image'))
      }
      return result
    }
  }

  async function discover() {
    reset()
    const generation = refreshGeneration
    const [status, catalog] = await Promise.all([
      getRuntimeStatus().catch(() => undefined),
      listMcpTools({}).catch(() => undefined),
    ])
    const servers = status?.servers.filter(server => server.state === 'running').map(server => server.name)
    const proxyServers = [...new Set([
      ...(servers ?? []),
      ...(catalog?.map(tool => tool.serverName) ?? []),
    ])].filter(serverName => serverName !== bundledTerminalServerName)
    const directAction = catalog?.filter(tool => tool.exposure === 'direct' && tool.toolName === 'computer_act')
    const action = directAction?.length === 1 && directAction[0]?.serverName === bundledTerminalServerName
      && directAction[0].name === `${bundledTerminalServerName}::computer_act`
      ? directAction[0].name
      : undefined
    const tools = await createMcpTools({
      listTools: name => listMcpTools(name === undefined ? undefined : { name }),
      callTool: executor(action, generation),
    }, {
      servers,
      direct: catalog,
      proxyServers,
      proxy: proxyServers.length ? 'explicit' : 'none',
    })
    if (generation === refreshGeneration)
      return { tools, connected: Boolean(servers?.length || catalog?.length) }
  }

  return { discover, reset }
}

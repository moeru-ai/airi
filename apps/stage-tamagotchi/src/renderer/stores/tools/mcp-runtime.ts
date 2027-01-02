import type { ChatRequestInput } from '@proj-airi/stage-shared/chat-request'
import type { CardToolCall } from '@proj-airi/stage-ui/stores/chat/card-scripts'
import type { McpToolRuntime } from '@proj-airi/stage-ui/tools/mcp'

import type { ElectronMcpCallToolResult } from '../../../shared/eventa'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { getBootProfileId } from '@proj-airi/stage-shared/storage'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'
import { getSpeechBusContext, voiceGenerationEnded } from '@proj-airi/stage-ui/services/speech/bus'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useCardRuntimeStore } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { CardStop } from '@proj-airi/stage-ui/stores/chat/card-scripts'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { createMcpTools } from '@proj-airi/stage-ui/tools/mcp'
import { McpToolClient } from '@proj-airi/stage-ui/tools/mcp-client'
import { nanoid } from 'nanoid'
import { onScopeDispose } from 'vue'

import * as v from 'valibot'

import { electronMcpCallTool, electronMcpGetRuntimeStatus, electronMcpListTools } from '../../../shared/eventa'
import { recipeFileRead, recipeFilesRemove, recipeFilesRemoveAll, recipeFileWrite, recipeFolder } from '../../../shared/eventa/recipe-files'
import { chatRequestCancel, chatRequestFinish, chatRequestRegister, hostApprovalPresented, hostCommandStarted } from '../../../shared/eventa/terminal-approval'

export const mcpToolIdPrefix = 'mcp:'

const bundledTerminalToolName = `${bundledTerminalServerName}::terminal_exec`

const commandOutputSchema = v.object({ exitCode: v.number(), stdout: v.string(), stderr: v.string() })

/**
 * What a script gets from a tool: the output of a command, the structured content of another tool, or else its text. An
 * error of the tool throws, with the output of the command or the text of the tool. `ofHost`: the result comes from the
 * bundled server of Terminal and Computer Use, where the Host writes its own decision into `status`. Another server can
 * have a field of that name in its data.
 */
function toolValue(result: ElectronMcpCallToolResult, ofHost: boolean): unknown {
  const text = (result.content ?? []).flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
  const status = ofHost ? result.structuredContent?.status : undefined
  // Auto refuses what it does not allow, and the code can then take another way. A no of the owner ends the script.
  if (status === 'rejected' && result.structuredContent?.approval !== 'auto')
    throw new CardStop('owner', 'The owner declined this call.')
  // An action on the desktop can fail after a part of it ran, and the service then says that nobody repeats it.
  const execution = v.safeParse(v.object({ doNotReplay: v.literal(true) }), ofHost ? result.structuredContent?.execution : undefined)
  if (status === 'unknown' || status === 'cancelled' || execution.success || result.dispatchOutcome === 'outcome_unknown')
    throw new CardStop('unknown', text || 'The result of the call is unknown. Check what it did before you repeat it.')
  const command = v.safeParse(commandOutputSchema, ofHost ? result.structuredContent?.backendResult : undefined)
  if (command.success) {
    const { exitCode, stdout, stderr } = command.output
    if (result.isError)
      throw new Error(`The command ended with the exit code ${exitCode}. ${[stderr, stdout].map(output => output.trim()).filter(Boolean).join('\n')}`)
    return { exitCode, stdout, stderr }
  }
  if (result.isError)
    throw new Error(text || 'The tool failed.')
  return result.structuredContent ?? text
}

/** Stage owns admission and execution. */
export function useMcpRuntime() {
  const chat = useChatStore()
  const recipes = useRecipesStore()
  const llmToolsStore = useLlmToolsStore()
  const cards = useCardRuntimeStore()
  const listMcpTools = useElectronEventaInvoke(electronMcpListTools)
  const getRuntimeStatus = useElectronEventaInvoke(electronMcpGetRuntimeStatus)
  const callMcpTool = useElectronEventaInvoke(electronMcpCallTool)
  const registerRequest = useElectronEventaInvoke(chatRequestRegister)
  const finishRequest = useElectronEventaInvoke(chatRequestFinish)
  const cancelRequest = useElectronEventaInvoke(chatRequestCancel)
  const folderOfRecipe = useElectronEventaInvoke(recipeFolder)
  const writeRecipeFile = useElectronEventaInvoke(recipeFileWrite)
  const readRecipeFile = useElectronEventaInvoke(recipeFileRead)
  const removeRecipeFiles = useElectronEventaInvoke(recipeFilesRemove)
  const removeAllRecipeFiles = useElectronEventaInvoke(recipeFilesRemoveAll)
  /** This window works with one profile until it reloads. A script never names the profile of its files. */
  const profileId = getBootProfileId()

  const requests = new Map<string, string>()
  /**
   * The commands of the chats that wait for the owner, by the id of their action. A notice brings the result of each one
   * and starts a turn. `next` resolves at the end of that turn to its id, or to undefined when no such turn comes.
   */
  const pending = new Map<string, { sessionId: string, turnId?: string, next: PromiseWithResolvers<string | undefined> }>()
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

  /** Who started a request, for a turn or a call of a card of the recipe. It names the lanes that keep the session mode. */
  function cardOrigin(recipeId: string) {
    const recipe = recipes.recipes.find(recipe => recipe.id === recipeId)
    return { kind: 'card' as const, recipeId, ...(recipe ? { recipeName: recipe.name } : {}), ...(recipe?.keepsSessionMode?.length ? { keeps: [...recipe.keepsSessionMode] } : {}) }
  }

  const stopBeforeSend = chat.onBeforeSend(async (text, context) => {
    const { sessionId, turnId, message } = context
    // A card wrote the text of this turn, with a report or for the owner's press. The Host asks for each of its actions,
    // except on the lanes where the owner let the cards of that recipe keep the mode of the session.
    const card = message.role === 'user' ? message.sentByCard : undefined
    await admit({ sessionId, turnId, text, ...(card ? { origin: cardOrigin(card.recipeId) } : {}) })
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
        // A cancelled turn gets no notice.
        for (const action of pending.values()) {
          if (action.sessionId === sessionId && action.turnId === turnId)
            action.next.resolve(undefined)
        }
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
  const runtime: McpToolRuntime = {
    listTools: name => listMcpTools(name === undefined ? undefined : { name }),
    callTool,
  }
  /** Gives a call whose reply got lost as a result that says so. */
  const client = new McpToolClient(runtime)

  /** The calls of cards that run now, by their turn, with the function that says whether the call waits for the owner or runs. */
  const cardCalls = new Map<string, (waits: boolean) => void>()
  const eventa = useElectronEventaContext().value
  onScopeDispose(eventa.on(hostApprovalPresented, ({ body }) => {
    if (!body)
      return
    const { sessionId, turnId } = body.kind === 'terminal' ? body.submission : body
    const call = cardCalls.get(turnId ?? '')
    call?.(true)
    // The result of a desktop action comes in the turn that asked for it.
    if (call || body.kind !== 'terminal')
      return
    const next = Promise.withResolvers<string | undefined>()
    pending.set(body.actionId, { sessionId, turnId, next })
    void next.promise.then(() => pending.delete(body.actionId))
  }))

  onScopeDispose(eventa.on(hostCommandStarted, ({ body }) => {
    if (body)
      cardCalls.get(body.turnId)?.(false)
  }))

  /**
   * Calls a tool for the script of a card. Each call is a request of its own, because no turn of the chat owns it, and the
   * Host asks for it as it asks for the actions of a turn of that card.
   */
  async function callToolForCard({ recipeId, sessionId, tool, args }: CardToolCall, signal: AbortSignal, onWaiting: (waits: boolean) => void): Promise<unknown> {
    const turnId = `card:${nanoid()}`
    // A command without a directory runs in the folder of the recipe, never where the last command of the chat ran.
    const terminal = tool === bundledTerminalToolName
    const ofHost = tool.startsWith(`${bundledTerminalServerName}::`)
    const payload = { name: tool, arguments: terminal ? { ...args, cwd: args.cwd ?? await folderOfRecipe({ profileId, recipeId }) } : args }
    await admit({ sessionId, turnId, text: '', origin: cardOrigin(recipeId), waits: true })
    cardCalls.set(turnId, onWaiting)
    try {
      // Another server asks nobody, so its call runs at once. The Host says when a command starts.
      if (!ofHost)
        onWaiting(false)
      // The call gets a signal of its own, because the signal of a script outlives its calls.
      const value = toolValue(await client.invoke(payload, { callId: turnId, attribution: { sessionId, turnId, toolCallId: turnId }, signal: AbortSignal.any([signal]) }), ofHost)
      // A desktop action is short, so its end says that it ran.
      if (ofHost && !terminal)
        onWaiting(false)
      return value
    }
    finally {
      cardCalls.delete(turnId)
      await close(sessionId, turnId, true)
    }
  }

  /** See `CardDevice.resultsOf`. */
  async function resultsOf(turnId: string): Promise<void> {
    await Promise.all([...pending.values()].filter(action => action.turnId === turnId).map(async (action) => {
      const next = await action.next.promise
      if (next !== undefined)
        await resultsOf(next)
    }))
  }

  onScopeDispose(cards.provideDevice({
    callTool: callToolForCard,
    writeFile: (recipeId, name, bytes) => writeRecipeFile({ profileId, recipeId, name, bytes }),
    readFile: (recipeId, name) => readRecipeFile({ profileId, recipeId, name }),
    removeFiles: recipeId => removeRecipeFiles({ profileId, recipeId }),
    removeAllFiles: () => removeAllRecipeFiles(),
    resultsOf,
  }))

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
    const tools = await createMcpTools(runtime, {
      servers,
      direct: catalog,
      proxyServers,
      proxy: proxyServers.length ? 'active' : 'none',
    })
    if (generation === refreshGeneration)
      return { tools, connected: Boolean(servers?.length || catalog?.length) }
  }

  /** Takes the turn that the notice of an action started. Undefined when the chat did not take the notice. */
  function noticeArrived(actionId: string, turn: Promise<string> | undefined) {
    pending.get(actionId)?.next.resolve(turn)
  }

  return { discover, cancelDiscovery, noticeArrived }
}

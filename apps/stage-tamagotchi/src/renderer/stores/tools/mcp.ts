import type { ExecutableTool } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'

import { defineInvokeHandler } from '@moeru/eventa'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { terminalNoticeSchema, terminalNoticeText } from '@proj-airi/stage-shared/terminal-approval'
import { useTextGeneration } from '@proj-airi/stage-ui/composables/text-generation'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useLlmToolsetPromptsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/toolset-prompts'
import { useCharacterRuntimeConfig } from '@proj-airi/stage-ui/stores/character'
import { registerHostChatBridge, useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useMcpStore } from '@proj-airi/stage-ui/stores/mcp'
import { TOOL_ICONS } from '@proj-airi/stage-ui/tools/icons'
import { MCP_AGENT_EXECUTION_PROMPT } from '@proj-airi/stage-ui/tools/mcp'
import { defineStore } from 'pinia'
import { onScopeDispose } from 'vue'

import * as v from 'valibot'

import { AUTO_REVIEW_FAST_MAX_TOKENS, AUTO_REVIEW_THINKING_MAX_TOKENS } from '../../../shared/auto-approval-review'
import {
  electronDualPathCheckCompletion,
  electronDualPathConsultConsciousness,
  electronDualPathDelegateOnce,
  electronDualPathEnsureLocalChatEndpoint,
  electronDualPathGetTaskState,
  electronDualPathIngestProjectSlice,
  electronDualPathRecordPromptContext,
} from '../../../shared/eventa/dual-path'
import { autoApprovalReview, autoApprovalReviewRequestSchema, terminalOutcomeNotice } from '../../../shared/eventa/terminal-approval'
import { resolveAutoReviewRoute, runAutoApprovalReview } from './auto-approval-review-run'
import { artistryToolReferences } from './built-in'
import { createDualPathChatBridge } from './dual-path-chat-bridge'
import { runDualPathConsciousnessConsult } from './dual-path-consciousness-consult'
import { mcpToolIdPrefix, useMcpRuntime } from './mcp-runtime'

export const useTamagotchiMcpToolsStore = defineStore('tamagotchi-mcp-tools', () => {
  const llmToolsStore = useLlmToolsStore()
  const llmToolsetPromptsStore = useLlmToolsetPromptsStore()
  const mcpStore = useMcpStore()
  const runtime = useMcpRuntime()
  const chat = useChatStore()
  const runtimeConfig = useCharacterRuntimeConfig()
  const textGeneration = useTextGeneration()
  const ensureLocalChatEndpoint = useElectronEventaInvoke(electronDualPathEnsureLocalChatEndpoint)
  const getTaskState = useElectronEventaInvoke(electronDualPathGetTaskState)
  const checkCompletion = useElectronEventaInvoke(electronDualPathCheckCompletion)
  const delegateOnce = useElectronEventaInvoke(electronDualPathDelegateOnce)
  const recordPromptContext = useElectronEventaInvoke(electronDualPathRecordPromptContext)
  const ingestProjectSlice = useElectronEventaInvoke(electronDualPathIngestProjectSlice)
  const stopHostChatBridge = registerHostChatBridge(createDualPathChatBridge({
    ensureLocalChatEndpoint: () => ensureLocalChatEndpoint(undefined),
    getTaskState: payload => getTaskState(payload),
    checkCompletion: payload => checkCompletion(payload),
    delegateOnce: payload => delegateOnce(payload),
    recordPromptContext: payload => recordPromptContext(payload),
    ingestProjectSlice: payload => ingestProjectSlice(payload),
    resolveRequestId: context => runtime.resolveRequestId(context),
  }))
  const stopReview = defineInvokeHandler(useElectronEventaContext().value, autoApprovalReview, async (input, options) => {
    const request = v.parse(autoApprovalReviewRequestSchema, input)
    const signal = options?.abortController?.signal ?? new AbortController().signal
    const { messages, binding } = await chat.getAutoReviewContext(request.sessionId, request.turnId)
    const { selection: consciousness, guard } = resolveAutoReviewRoute(
      binding,
      () => runtimeConfig.resolveForSession(request.sessionId)?.consciousness,
      () => runtimeConfig.resolveAccountDefaults().consciousness,
    )
    return runAutoApprovalReview({
      request,
      signal,
      consciousnessConfigured: Boolean(consciousness.provider && consciousness.model),
      messages,
      generateText: (conversation, reviewSignal) => textGeneration.generateText({
        providerId: consciousness.provider,
        model: consciousness.model,
        temperature: 0,
        maxTokens: request.stage === 'fast' ? AUTO_REVIEW_FAST_MAX_TOKENS : AUTO_REVIEW_THINKING_MAX_TOKENS,
      }, guard)(conversation, reviewSignal),
    })
  })
  const stopDualPathConsult = defineInvokeHandler(useElectronEventaContext().value, electronDualPathConsultConsciousness, async (input, options) => {
    const signal = options?.abortController?.signal ?? new AbortController().signal
    return runDualPathConsciousnessConsult({
      request: input,
      signal,
      consciousnessConfigured: consciousness.configured,
      activeProvider: consciousness.activeProvider,
      activeModel: consciousness.activeModel,
      generateText: (conversation, consultSignal) => textGeneration.generateText({
        providerId: consciousness.activeProvider,
        model: consciousness.activeModel,
        temperature: 0,
        maxTokens: input.maxTokens ?? 512,
      })(conversation, consultSignal),
    })
  })
  const stopNotice = defineInvokeHandler(useElectronEventaContext().value, terminalOutcomeNotice, async (input, options) => {
    const notice = v.parse(terminalNoticeSchema, input)
    const messageId = `terminal:${notice.actionId}`
    const receipt = await chat.notifyConversation(notice.sessionId, {
      source: 'airi:terminal-settlement',
      messageId,
      text: terminalNoticeText(notice),
    }, {
      waitForCompletion: false,
      signal: options?.abortController?.signal,
      continueFrom: { turnId: notice.turnId, tools: artistryToolReferences },
    })
    if (!receipt)
      throw new Error('The original Terminal conversation cannot accept this notice.')
    return { status: 'stored' as const, sessionId: receipt.sessionId, messageId: receipt.messageId }
  })
  onScopeDispose(() => {
    stopHostChatBridge()
    stopReview()
    stopDualPathConsult()
    stopNotice()
  })

  function registeredToolIds() {
    return llmToolsStore.tools
      .filter(tool => tool.id.startsWith(mcpToolIdPrefix))
      .map(tool => tool.id)
  }

  async function refresh() {
    const catalog = await runtime.discover()
    if (!catalog)
      return
    mcpStore.connected = catalog.connected
    if (catalog.connected) {
      llmToolsetPromptsStore.registerToolsetPrompts('mcp-tools', [{
        id: 'agent-execution',
        title: 'Agent execution',
        content: MCP_AGENT_EXECUTION_PROMPT,
      }])
    }
    else {
      llmToolsetPromptsStore.clearToolsetPrompts('mcp-tools')
    }

    llmToolsStore.removeToolsByIds(...registeredToolIds())
    llmToolsStore.addTools(...catalog.tools.map(tool => ({
      ...tool,
      icon: TOOL_ICONS.mcp,
      id: `${mcpToolIdPrefix}${tool.name}`,
    } satisfies ExecutableTool)))
  }

  function dispose() {
    runtime.cancelDiscovery()
    llmToolsStore.removeToolsByIds(...registeredToolIds())
    llmToolsetPromptsStore.clearToolsetPrompts('mcp-tools')
  }

  return {
    dispose,
    refresh,
  }
}, {
  synced: {
    actions: ['dispose', 'refresh'],
    state: false,
  },
})

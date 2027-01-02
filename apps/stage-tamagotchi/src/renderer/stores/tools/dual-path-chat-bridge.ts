import type { CompletionCheck } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { HostChatBridge } from '@proj-airi/stage-ui/stores/chat'

import type {
  DualPathCheckCompletionPayload,
  DualPathDelegateOncePayload,
  DualPathDelegateOnceResponse,
  DualPathEnsureLocalChatEndpointResponse,
  DualPathGetTaskStatePayload,
  DualPathGetTaskStateResponse,
  DualPathIngestProjectSlicePayload,
  DualPathIngestProjectSliceResponse,
  DualPathRecordPromptContextPayload,
} from '../../../shared/eventa/dual-path'

import { errorMessageFrom } from '@moeru/std'
import { chat } from '@xsai/text-chat'

export interface DualPathChatBridgeDeps {
  ensureLocalChatEndpoint: () => Promise<DualPathEnsureLocalChatEndpointResponse>
  getTaskState: (payload: DualPathGetTaskStatePayload) => Promise<DualPathGetTaskStateResponse>
  checkCompletion: (payload: DualPathCheckCompletionPayload) => Promise<CompletionCheck>
  delegateOnce: (payload: DualPathDelegateOncePayload) => Promise<DualPathDelegateOnceResponse>
  recordPromptContext?: (payload: DualPathRecordPromptContextPayload) => Promise<unknown>
  ingestProjectSlice?: (payload: DualPathIngestProjectSlicePayload) => Promise<DualPathIngestProjectSliceResponse>
  resolveRequestId: (context: { sessionId: string, turnId: string }) => string | undefined
  warn?: (message: string, error?: unknown) => void
}

const LOCAL_OPEN_PROVIDER_ID = 'airi-open-local'
const LOCAL_OPEN_API_KEY = 'local-open-model'
const MAX_BLOCKERS_IN_ESCALATION = 8
const MAX_BLOCKER_CHARS = 200
export const NO_TOOL_GROUNDING_RULE = 'Never fabricate local filenames, directory contents, command output, or screen/window states. Whenever tools are provided this turn and the user asks about local disks, files, commands, or the desktop, you must directly call the matching tool to look it up first; saying "I don\'t see it" or "there are no files" without calling a tool is forbidden. Only when no tools are provided, or a tool genuinely failed or returned empty, may you honestly say so.'
export const PERSONA_PRESERVING_TONE_HINT = 'Keep your original natural, warm tone as if chatting with a friend, and clearly explain what you observed; strictly avoid bureaucratic or robotic report boilerplate such as "verification results have returned", "full verification completed", or "everything is fine"; do not claim a change is finished before you have confirmed it, and do not copy raw JSON field names.'

const LEADING_TIME_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\]\s*/
const FOLLOW_UP_CONTINUATION_RE = /^(?:um|uh|oh|ok|okay|and|so|then|what next|what's next|anything else|any results|got results|done yet|finished yet|fixed yet|keep going|go on|continue|next|and then|after that|then what|try again)\b/i
const ACTION_NUDGE_RE = /\b(?:check|look|look at|take a look|peek|run|execute|try|retry|try again|go ahead|start|begin|use the tool|call the tool|with the tool|hand(?:ing)? (?:it )?over|take over|control|you handle|you do it|take it from here|your turn|continue|go on|keep going)\b/i
const LIBRARY_EXPLICIT_INTENT_RE = /\b(?:library|reference card|pitfall|pitfalls)\b/i
const PROJECT_MEMORY_EXPLICIT_INTENT_RE = /\bproject\s*(?:shards?|memory|archives?|dossiers?|profile)\b|\b(?:historical decisions|previous projects?|prior projects?|coupling|coupled)\b|\bproject\s*shard\b|\bproject\s*memory\b/i
const DESKTOP_INTENT_RE = /\b(?:desktop|window|windows|screen|screenshot|see the screen|click|button|icon|icons|browser|webpage|tab|open (?:the )?app|launch (?:the )?app|scroll|page down|page up|scroll down|scroll up|type|keyboard|hotkey|shortcut|mouse|focus|foreground|foreground app|program|notepad|paint|wechat|application|software|page|list|text box|operate the computer|control the computer|open the game|launch the game|play the game|play (?:a )?game|beat the game|\.exe\b|computer[\s_-]?use|steam|window|screen|click|button|browser|tab|desktop|scroll|focus|open app|pagedown|pageup|hotkey|chrome|edge|vscode|notepad|explorer|computer_observe|computer_act|computer_verify|dual_path_delegate)\b/i
const TERMINAL_INTENT_RE = /\b(?:file|files|folder|directory|path|paths|terminal|command|code|log|logs|test|tests|compile|build|disk|drive|partition|local|machine|host|system|process|processes|memory|vram|gpu|port|ports|environment variable|env var|workspace|repo|repository|tool|tools|download|documents?|notes?|drafts?|config)\b|[a-z]\s*(?:drive|[a-z]:[\\/])|[a-z]:[\\/]|git|npm|pnpm|python|powershell|bash|mcp|gpu|vram|cpu|disk|drive|process|port|workspace|repo|local|src\/|apps\/|packages\/|services\/|\bread\b|\blist\b|\bgrep\b|\brun\b|\bbuild\b|\btest\b|\bfile\b|\bfolder\b|\bdir\b|terminal_exec|get-childitem|get-location|dual_path_delegate/i

export type LocalTurnIntent = 'chat' | 'terminal' | 'desktop'

/** Lightweight intent classifier for pruning tool schemas on low-VRAM local models. */
export function classifyLocalTurnIntent(userText: string): LocalTurnIntent {
  const text = userText.trim().replace(LEADING_TIME_PREFIX_RE, '').trim()
  if (!text)
    return 'chat'
  if (DESKTOP_INTENT_RE.test(text))
    return 'desktop'
  if (TERMINAL_INTENT_RE.test(text))
    return 'terminal'
  return 'chat'
}

function matchesToolSuffix(toolName: string, allowed: readonly string[]): boolean {
  return allowed.some(suffix => toolName === suffix || toolName.endsWith(`::${suffix}`) || toolName.endsWith(`_${suffix}`))
}

const TERMINAL_TOOL_ALLOWLIST = [
  'terminal_exec',
  'dual_path_read_evidence',
  'dual_path_delegate',
] as const

const DESKTOP_TOOL_ALLOWLIST = [
  'computer_observe',
  'computer_act',
  'computer_verify',
  'terminal_exec',
  'dual_path_read_evidence',
  'dual_path_delegate',
] as const

const COMPACT_CALL_SUMMARY_DESC = 'Short label for this call.'
const COMPACT_CALL_ICON_DESC = '1-3 Tabler icon names.'
const MAX_LOCAL_TOOL_DESC_CHARS = 160
const MAX_LOCAL_PROP_DESC_CHARS = 90

function trimDescription(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars)
    return cleaned
  const head = cleaned.slice(0, maxChars)
  const lastPeriod = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'))
  if (lastPeriod >= Math.floor(maxChars * 0.45))
    return head.slice(0, lastPeriod + 1).trim()
  return `${head.trimEnd()}…`
}

function compactSchemaNode(node: unknown, propName?: string): unknown {
  if (!node || typeof node !== 'object' || Array.isArray(node))
    return node
  const record = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === '$schema')
      continue
    if (key === 'description' && typeof value === 'string') {
      if (propName === 'call_summary')
        out[key] = COMPACT_CALL_SUMMARY_DESC
      else if (propName === 'call_icon')
        out[key] = COMPACT_CALL_ICON_DESC
      else
        out[key] = trimDescription(value, MAX_LOCAL_PROP_DESC_CHARS)
      continue
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const compactedProps: Record<string, unknown> = {}
      for (const [pKey, pVal] of Object.entries(value as Record<string, unknown>))
        compactedProps[pKey] = compactSchemaNode(pVal, pKey)
      out[key] = compactedProps
      continue
    }
    if (key === 'items') {
      out[key] = compactSchemaNode(value)
      continue
    }
    out[key] = value
  }
  return out
}

type ToolLike = { name: string, description?: string, inputSchema?: unknown } | { type: 'function', function: { name: string, description?: string, parameters?: unknown } }

function toolNameOf(tool: ToolLike): string {
  return 'function' in tool ? tool.function.name : tool.name
}

function toolDescOf(tool: ToolLike): string | undefined {
  return 'function' in tool ? tool.function.description : tool.description
}

function toolParamsOf(tool: ToolLike): unknown {
  return 'function' in tool ? tool.function.parameters : tool.inputSchema
}

export function compactToolForLocalModel<T extends ToolLike>(tool: T): T {
  if ('function' in tool) {
    const fn = tool.function
    const compactedFn = {
      ...fn,
      ...(typeof fn.description === 'string' && fn.description.trim()
        ? { description: trimDescription(fn.description, MAX_LOCAL_TOOL_DESC_CHARS) }
        : {}),
      ...(fn.parameters && typeof fn.parameters === 'object'
        ? { parameters: compactSchemaNode(fn.parameters) }
        : {}),
    }
    return {
      ...tool,
      function: compactedFn,
    }
  }
  return {
    ...tool,
    ...(typeof tool.description === 'string' && tool.description.trim()
      ? { description: trimDescription(tool.description, MAX_LOCAL_TOOL_DESC_CHARS) }
      : {}),
    ...(tool.inputSchema && typeof tool.inputSchema === 'object'
      ? { inputSchema: compactSchemaNode(tool.inputSchema) }
      : {}),
  }
}

function summarizeBlockers(blockers: string[]): string[] {
  return blockers
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, MAX_BLOCKERS_IN_ESCALATION)
    .map(item => item.length > MAX_BLOCKER_CHARS ? `${item.slice(0, MAX_BLOCKER_CHARS)}...` : item)
}

export function createDualPathChatBridge(deps: DualPathChatBridgeDeps): HostChatBridge {
  const warn = deps.warn ?? ((message: string, error?: unknown) => {
    console.warn(`[DualPathChatBridge] ${message}`, error !== undefined ? errorMessageFrom(error) ?? error : '')
  })

  let lastCompactEnabled = false
  let lastLocalBrainEnabled = false
  let lastExternalDelegationEnabled = true
  const sessionHasBlockingTask = new Map<string, boolean>()
  const sessionHasPriorTask = new Map<string, boolean>()
  const sessionHasProjectIndex = new Map<string, boolean>()
  const sessionLastToolLane = new Map<string, 'terminal' | 'desktop'>()
  const sessionGoalToolLane = new Map<string, 'terminal' | 'desktop'>()

  function resolveEffectiveIntent(sessionId: string, userText?: string, updateMemory = false): LocalTurnIntent | undefined {
    if (userText === undefined)
      return undefined
    const raw = classifyLocalTurnIntent(userText)
    if (raw === 'terminal' || raw === 'desktop') {
      if (updateMemory)
        sessionLastToolLane.set(sessionId, raw)
      return raw
    }
    const cleaned = userText.trim().replace(LEADING_TIME_PREFIX_RE, '').trim()
    const inheritedLane = sessionLastToolLane.get(sessionId) ?? sessionGoalToolLane.get(sessionId)
    if (ACTION_NUDGE_RE.test(cleaned)) {
      if (inheritedLane) {
        if (updateMemory)
          sessionLastToolLane.set(sessionId, inheritedLane)
        return inheritedLane
      }
    }
    else if (sessionHasBlockingTask.get(sessionId) && inheritedLane) {
      return inheritedLane
    }
    else if (updateMemory && !FOLLOW_UP_CONTINUATION_RE.test(cleaned)) {
      sessionLastToolLane.delete(sessionId)
    }
    return 'chat'
  }

  function shouldCarryTaskOnChatTurn(sessionId: string, userText?: string): boolean {
    if (sessionHasBlockingTask.get(sessionId))
      return true
    if (!sessionHasPriorTask.get(sessionId) || !userText)
      return false
    const cleaned = userText.trim().replace(LEADING_TIME_PREFIX_RE, '').trim()
    return FOLLOW_UP_CONTINUATION_RE.test(cleaned)
  }

  return {
    async resolveChatOverride(_sessionId: string) {
      let endpoint: DualPathEnsureLocalChatEndpointResponse | undefined
      try {
        endpoint = await deps.ensureLocalChatEndpoint()
      }
      catch (error) {
        lastLocalBrainEnabled = false
        lastCompactEnabled = false
        lastExternalDelegationEnabled = true
        warn('Failed to ensure local chat endpoint; falling back to default provider.', error)
        return undefined
      }

      if (!endpoint?.enabled || !endpoint.baseUrl || !endpoint.modelId) {
        lastLocalBrainEnabled = false
        lastCompactEnabled = false
        lastExternalDelegationEnabled = true
        return undefined
      }

      lastLocalBrainEnabled = true
      lastCompactEnabled = endpoint.compactLocalContext ?? true
      lastExternalDelegationEnabled = endpoint.externalDelegationEnabled ?? true

      const normalizedBaseUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/v1/` as `${string}/`
      const enablePrefAdapter = endpoint.enablePrefAdapter
      const chatProvider: GenerationProvider = {
        generation: (model: string) => ({
          protocol: 'chat-completions',
          model: chat({
            baseURL: normalizedBaseUrl,
            apiKey: LOCAL_OPEN_API_KEY,
            model,
            ...(enablePrefAdapter ? { headers: { 'X-Airi-Enable-Pref': 'true' } } : {}),
          }),
          config: {
            baseURL: normalizedBaseUrl,
            apiKey: LOCAL_OPEN_API_KEY,
            model,
            ...(enablePrefAdapter ? { headers: { 'X-Airi-Enable-Pref': 'true' } } : {}),
          },
        }),
      }

      return {
        providerId: LOCAL_OPEN_PROVIDER_ID,
        model: endpoint.modelId,
        chatProvider,
        ...(endpoint.contextWindowTokens !== undefined ? { contextWindowTokens: endpoint.contextWindowTokens } : {}),
        ...(endpoint.modelMaxOutputTokens !== undefined ? { modelMaxOutputTokens: endpoint.modelMaxOutputTokens } : {}),
      }
    },

    shouldUseCompactLocalPrompt(_sessionId: string) {
      return lastLocalBrainEnabled && lastCompactEnabled
    },

    shouldInjectLocalToolsetPrompt(sessionId: string, userText?: string) {
      if (!lastLocalBrainEnabled || !lastCompactEnabled)
        return true
      if (
        userText !== undefined
        && resolveEffectiveIntent(sessionId, userText, false) === 'chat'
        && !shouldCarryTaskOnChatTurn(sessionId, userText)
        && !LIBRARY_EXPLICIT_INTENT_RE.test(userText)
        && !sessionHasProjectIndex.get(sessionId)
        && !PROJECT_MEMORY_EXPLICIT_INTENT_RE.test(userText)
      ) {
        return false
      }
      return true
    },

    selectToolsForTurn({ sessionId, userText, tools, systemPrompt }) {
      if (!lastLocalBrainEnabled || !lastCompactEnabled)
        return tools
      const intent = resolveEffectiveIntent(sessionId, userText, false) ?? 'chat'
      const explicitLibraryLookup = LIBRARY_EXPLICIT_INTENT_RE.test(userText)
      const includeProjectActivate = Boolean(sessionHasProjectIndex.get(sessionId) || PROJECT_MEMORY_EXPLICIT_INTENT_RE.test(userText))
      let selected: typeof tools
      if (intent === 'chat') {
        const chatAllowlist = [
          ...(shouldCarryTaskOnChatTurn(sessionId, userText) ? ['dual_path_read_evidence'] : []),
          ...(explicitLibraryLookup ? ['dual_path_library_lookup'] : []),
          ...(includeProjectActivate ? ['dual_path_project_activate'] : []),
        ]
        selected = chatAllowlist.length > 0
          ? tools.filter(tool => matchesToolSuffix(toolNameOf(tool), chatAllowlist))
          : []
      }
      else {
        const rawAllowlist = intent === 'desktop' ? DESKTOP_TOOL_ALLOWLIST : TERMINAL_TOOL_ALLOWLIST
        const baseAllowlist = lastExternalDelegationEnabled
          ? rawAllowlist
          : rawAllowlist.filter(name => name !== 'dual_path_delegate')
        const allowlist = [
          ...baseAllowlist,
          ...(explicitLibraryLookup ? ['dual_path_library_lookup'] : []),
          ...(includeProjectActivate ? ['dual_path_project_activate'] : []),
        ]
        selected = tools.filter(tool => matchesToolSuffix(toolNameOf(tool), allowlist))
      }
      selected = selected.map(tool => compactToolForLocalModel(tool))
      if (deps.recordPromptContext && selected.length > 0) {
        let plainTools: Array<Record<string, unknown>>
        try {
          const serializedTools = selected.map(tool => ({
            type: 'function',
            function: {
              name: toolNameOf(tool),
              ...(toolDescOf(tool) ? { description: toolDescOf(tool) } : {}),
              parameters: toolParamsOf(tool) ?? { type: 'object', properties: {} },
            },
          }))
          // Strip Vue/Pinia reactive Proxies so Electron IPC structuredClone never throws DataCloneError.
          plainTools = JSON.parse(JSON.stringify(serializedTools)) as Array<Record<string, unknown>>
        }
        catch {
          plainTools = selected.map(tool => ({
            type: 'function',
            function: { name: toolNameOf(tool) },
          }))
        }
        void deps.recordPromptContext({
          sessionId,
          ...(systemPrompt?.trim() ? { systemPrompt } : {}),
          tools: plainTools,
        }).catch(error => warn('Failed to record runtime prompt context.', error))
      }
      return selected
    },

    async getSystemSupplement(sessionId: string, userText?: string) {
      try {
        let intent = resolveEffectiveIntent(sessionId, userText, true)
        const result = await deps.getTaskState({
          sessionId,
          ...(userText !== undefined && userText.trim() ? { userText } : {}),
          ...(intent ? { lane: intent } : {}),
        })
        const goalText = result?.taskState?.goal?.trim()
        if (goalText) {
          const goalIntent = classifyLocalTurnIntent(goalText)
          if (goalIntent === 'desktop' || goalIntent === 'terminal')
            sessionGoalToolLane.set(sessionId, goalIntent)
          else
            sessionGoalToolLane.delete(sessionId)
        }
        else {
          sessionGoalToolLane.delete(sessionId)
        }
        const hasBlockingTask = Boolean(
          result?.hasPendingWrite
          || result?.taskState?.pendingObligations?.some(item => item.status === 'open'),
        )
        const hasSubstantiveHistory = Boolean(
          result?.taskState?.completedFindings?.length
          || result?.taskState?.userCorrections?.length
          || result?.taskState?.failedAttempts?.length,
        )
        const hasPriorTask = Boolean(
          hasBlockingTask
          || hasSubstantiveHistory
          || result?.taskState?.goal,
        )
        sessionHasBlockingTask.set(sessionId, hasBlockingTask)
        sessionHasPriorTask.set(sessionId, hasPriorTask)
        // Re-resolve intent after hydrating persisted goal/blocking-task state across app restarts.
        if (intent === 'chat' && userText !== undefined)
          intent = resolveEffectiveIntent(sessionId, userText, true)
        const preferenceStylePrompt = result?.preferenceStylePrompt?.trim() ?? ''
        const projectIndexPrompt = result?.projectIndexPrompt?.trim() ?? ''
        sessionHasProjectIndex.set(sessionId, Boolean(projectIndexPrompt))
        // Keep pure casual/emotional chat free of engineering rules unless a write/obligation is open or the user continues the task.
        if (intent === 'chat' && !shouldCarryTaskOnChatTurn(sessionId, userText)) {
          const casualParts = [projectIndexPrompt, preferenceStylePrompt].filter(Boolean)
          return casualParts.length > 0 ? casualParts.join('\n\n') : undefined
        }
        const includeFactSummary = intent === undefined || intent === 'chat' || hasBlockingTask || hasSubstantiveHistory
        const factSummary = includeFactSummary
          ? (lastCompactEnabled
              ? (result?.naturalFactSummary?.trim() || result?.formattedSummary?.trim() || '')
              : (result?.formattedSummary?.trim() || ''))
          : ''
        const libraryPrompt = intent !== 'chat' ? (result?.libraryPrompt?.trim() ?? '') : ''
        const parts = [
          NO_TOOL_GROUNDING_RULE,
          PERSONA_PRESERVING_TONE_HINT,
          projectIndexPrompt,
          libraryPrompt,
          factSummary,
          preferenceStylePrompt,
        ].filter(Boolean)
        return parts.join('\n\n')
      }
      catch (error) {
        warn('Failed to fetch structured task state supplement.', error)
        return undefined
      }
    },

    async onLocalContextCompacted(payload) {
      if (!deps.ingestProjectSlice || !payload.slices.length)
        return
      let plainSlices: DualPathIngestProjectSlicePayload['slices']
      try {
        // Strip Vue/Pinia reactive proxies before Electron IPC structuredClone.
        plainSlices = JSON.parse(JSON.stringify(payload.slices)) as DualPathIngestProjectSlicePayload['slices']
      }
      catch {
        plainSlices = payload.slices.map(slice => ({
          role: slice.role,
          text: String(slice.text ?? ''),
          ...(slice.toolName ? { toolName: String(slice.toolName) } : {}),
          ...(slice.evidenceId ? { evidenceId: String(slice.evidenceId) } : {}),
        }))
      }
      await deps.ingestProjectSlice({
        sessionId: payload.sessionId,
        slices: plainSlices,
      }).catch(error => warn('Failed to ingest compacted local context slices.', error))
    },

    async checkCompletion(context) {
      const requestId = deps.resolveRequestId(context)
      if (!requestId)
        return { status: 'pass' }

      try {
        return await deps.checkCompletion({
          requestId,
          attribution: {
            sessionId: context.sessionId,
            turnId: context.turnId,
          },
        })
      }
      catch (error) {
        warn('Failed to run completion check; passing advisory check.', error)
        return { status: 'pass' }
      }
    },

    async onReplanNeeded(context) {
      const requestId = deps.resolveRequestId({
        sessionId: context.sessionId,
        turnId: context.turnId,
      })
      const blockers = summarizeBlockers(context.blockers)
      const blockerLine = blockers.length > 0 ? blockers.join(' | ') : 'none reported'
      try {
        const response = await deps.delegateOnce({
          ...(requestId ? { requestId } : {}),
          attribution: {
            sessionId: context.sessionId,
            turnId: context.turnId,
          },
          scope: 'stall_replan',
          allowExternalEgress: true,
          systemPrompt: 'Provide concise, read-only strategic guidance to unblock a stalled step. Do not request credentials or assume unverified outcomes.',
          userPrompt: `Stall replan after ${context.completedSteps} steps (lastProgress=${context.lastProgress}). Blockers: ${blockerLine}`,
        })

        const adviceText = response?.advice?.adviceText
        if (response?.ok && response.accepted && typeof adviceText === 'string' && adviceText.trim())
          return adviceText.trim()
        return undefined
      }
      catch (error) {
        warn('Failed to request replan delegation advice.', error)
        return undefined
      }
    },
  }
}

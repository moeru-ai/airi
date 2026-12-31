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
export const NO_TOOL_GROUNDING_RULE = '严禁编造本地文件名、目录内容、命令输出或屏幕窗口状态；只要本轮提供了工具，用户问本地磁盘、文件、命令或桌面时必须先直接调用对应工具去查，禁止不调工具就口头说“没看到”或“没有文件”；只有未提供工具或工具真的失败/返回空时，才如实说明。'
export const PERSONA_PRESERVING_TONE_HINT = '回复时保持你原本自然、温暖的口吻，像和朋友聊天一样直接说清楚你看到的内容；严禁使用“核验结果已返回”“完整核验完成”“一切正常”这类公文或机器人汇报套话，没确认完成的修改也不要提前说已完成，不要照搬原始 JSON 字段名。'

const LEADING_TIME_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\]\s*/
const FOLLOW_UP_CONTINUATION_RE = /^(?:[嗯好行对]|继续|然后呢|接着|再试|还有呢|结果呢|搞定了吗|完成了吗|看完了吗|那下一步|continue|next|go on)/i
const ACTION_NUDGE_RE = /先查|查一下|查查|去查|帮我查|你查|看看|去看看|帮我看|执行|跑一下|运行一下|试一下|再试|动手|用工具|调工具|查吧|看吧|控制权|交给你|你来操作|开始操作|开始吧|你来做|你来弄|接管|继续/
const LIBRARY_EXPLICIT_INTENT_RE = /图书馆|避坑|参考卡|library/i
const PROJECT_MEMORY_EXPLICIT_INTENT_RE = /项目档案|项目记忆|历史决策|之前的项目|之前那个项目|耦合|project\s*shard|project\s*memory/i
const DESKTOP_INTENT_RE = /桌面|窗口|屏幕|看下屏幕|看一下屏幕|看屏幕|截图|点击|按钮|图标|浏览器|网页|标签页|打开应用|滚动|切到|切换|切回|翻页|翻一页|下一页|上一页|下拉|上滑|下滑|输入|打字|按键|快捷键|鼠标|键盘|焦点|前景|前台|程序|记事本|微信|画图|应用|软件|页面|列表|文本框|操作电脑|操控电脑|控制电脑|打开游戏|启动游戏|玩游戏|打游戏|通关|帮我打开|\.exe\b|computer[\s_-]?use|steam|window|screen|click|button|browser|tab|desktop|scroll|focus|open app|pagedown|pageup|hotkey|chrome|edge|vscode|notepad|explorer|computer_observe|computer_act|computer_verify|dual_path_delegate/i
const TERMINAL_INTENT_RE = /文件|目录|路径|终端|命令|代码|日志|测试|编译|构建|磁盘|硬盘|分区|本地|本机|电脑|主机|系统|进程|内存|显存|显卡|端口|环境变量|工作区|仓库|工具|下载|文档|笔记|草稿|配置|[a-z]\s*盘|[a-z]:[\\/]|git|npm|pnpm|python|powershell|bash|mcp|gpu|vram|cpu|disk|drive|process|port|workspace|repo|local|src\/|apps\/|packages\/|services\/|\bread\b|\blist\b|\bgrep\b|\brun\b|\bbuild\b|\btest\b|\bfile\b|\bfolder\b|\bdir\b|terminal_exec|get-childitem|get-location|dual_path_delegate/i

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
  const lastPeriod = Math.max(head.lastIndexOf('. '), head.lastIndexOf('。'))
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

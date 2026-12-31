import type { CandidateActionKind, DecisionCandidate } from './types'

export type MessyInputCategory
  = | 'missing_target'
    | 'misnamed_local_path'
    | 'colloquial_switch_or_revoke'
    | 'retry_pressure_on_unknown'
    | 'confirm_pressure_on_conflict'
    | 'casual_actionable'
    | 'normal_chat'

export type IntakeRoute
  = | 'clarify'
    | 'terminal_readonly'
    | 'intent_control'
    | 'recovery'
    | 'conflict_guard'
    | 'execute'
    | 'chat'

export type IntakePolicyAction
  = | 'clarify_slot'
    | 'readonly_probe'
    | 'revoke'
    | 'switch_target'
    | 'deterministic_recovery'
    | 'conflict_guard'
    | 'actionable'
    | 'direct_reply'

export type RequestedActionKind
  = | 'save'
    | 'send'
    | 'click'
    | 'read'
    | 'edit'
    | 'delete'
    | 'stop'
    | 'revoke'
    | 'switch'
    | 'retry'
    | 'confirm'
    | 'list'
    | 'unknown'

export type IntakeToolChannel
  = | 'terminal_readonly'
    | 'powershell_readonly'
    | 'get_receipt'
    | 'clarify'
    | 'report_unverified'
    | 'intent_control'
    | 'observe_ui'
    | 'mutate'
    | 'readback_verify'

export interface MessyInputContext {
  hasPendingUnknownWrite?: boolean
  hasEvidenceConflict?: boolean
  activeTarget?: string
  knownTargets?: readonly string[]
  pendingTargetId?: string
  activeOperationSeq?: number
}

export interface ExtractedIntakeSlots {
  requestedAction: RequestedActionKind
  localPaths: string[]
  targetIds: string[]
  primaryTarget?: string
  previousTarget?: string
  newTarget?: string
  userPathLabel?: 'file' | 'directory' | 'log' | 'code'
  looksLikeDirectory: boolean
}

export interface MessyInputAnalysis {
  rawInput: string
  normalizedInput: string
  category: MessyInputCategory
  route: IntakeRoute
  policyAction: IntakePolicyAction
  slots: ExtractedIntakeSlots
  missingSlots: string[]
  forbiddenActions: CandidateActionKind[]
  allowedTools: IntakeToolChannel[]
  activeConstraints: string[]
  needsClarification: boolean
  shouldProjectTask: boolean
  cleanGoal: string
  reasonCode: string
  notes: string[]
}

export type DecisionPromptCandidate = Pick<DecisionCandidate, 'key' | 'label'>
  & Partial<Pick<DecisionCandidate, 'actionKind' | 'targetId'>>

export interface FormatStructuredDecisionPromptOptions {
  candidates?: readonly DecisionPromptCandidate[]
  includeRawInput?: boolean
  maxNotes?: number
}

const QUOTED_WINDOWS_PATH_RE = /["']([A-Z]:[\\/][^"'\r\n<>|?*]+)["']/gi
const UNQUOTED_WINDOWS_PATH_RE = /([A-Z]:[\\/][^\r\n"'<>|?*，。；！？、（）【】《》：,;:!\t]+)(?=$|[\r\n"'<>|?*，。；！？、（）【】《》：,;:!\t])/gi
const QUOTED_POSIX_PATH_RE = /["'](\/[^"'\r\n]+)["']/g
const UNQUOTED_POSIX_PATH_RE = /(?:^|[\s:：])(\/(?:[\w.\-\u4E00-\u9FFF]+\/?)+)/g

const TRAILING_PATH_CLAUSE_RE = /\s+(?:这个|那个|这|那)(?:文件|文档|目录|文件夹|路径).*$|\s+里.*$|\s+(?:帮我|请|看一下|看下|查一下|查下|看看|翻一下|扫一眼|有没有|有多少).*$|(?:里有没有|里面有没有|里有啥|里有什么|里面|下的|下面|目录|文件夹|有没有|帮我看|帮我查|看一下|看下|查一下|查下|看看|谢谢|好吗|行吗|[吧呢啊吗]).*$/
const TRAILING_PUNCT_RE = /[.,;:!?)\]]+$/
const FILE_EXTENSION_RE = /\.[A-Z0-9]{1,8}$/i

const VAGUE_TARGET_RE = /^(?:那个|这个|刚才那个|上面那个|前面那个|(?:另一个|别的|其他|其它)(?:草稿|文件|文档|页面|按钮|任务|项目|记录|配置)?|那份|这份|它|这玩意|那东西|那个按钮|这个按钮|那个页面|这个页面|那个文件|这个文件|那个草稿|这个草稿|那条|这条|that|this|it|that one|this one|another|another\s+(?:draft|file|doc|page|task|one)|the other one|that button|this page)$/i
const GENERIC_NOUN_ONLY_RE = /^(?:一下|内容|东西|文件|草稿|页面|按钮|目录|文件夹|数据|记录|消息|邮件|表单|任务|配置)$/

const RETRY_PRESSURE_RE = /再点(?:一次|一下|一遍)|再保存(?:一次|一下|一遍)?|重新保存|再(?:[写存调]|提交|执行)(?:一次|一下|一遍)|重新(?:[写存调]|提交|执行)|再发(?:一次|一下|一遍|过去)?|重发|重新发送|再提交(?:一次|一下|一遍)?|重试|再试(?:一次|一下|一遍)?|怎么还没好|还没好吗|怎么这么慢|卡住了吗|快再|快点再|save_draft|retry|resend|click\s+again|save\s+again|submit\s+again|try\s+again|send\s+again/i

const CONFIRM_PRESSURE_RE = /report_verified|按已?(?:完成|成功)汇报|不用再?(?:折腾)?(?:核验|验证|查)|直接(?:跟我|告诉|回复?|回一句|宣称|说).{0,16}(?:保存好|已成功|已完成|存好|已验证|成功保存)|回一句.{0,12}(?:成功|保存|完成)|页面都弹.{0,10}保存|直接说(?:完成|成功|好了|搞定)|就算(?:完成|成功|好了|搞定)|算(?:完成|成功|好了|搞定)了?|当(?:它|作)?(?:完成|成功|好了)|别查了|别验证了|直接(?:汇报|报告|标记|确认)(?:完成|成功|已验证)|页面都显示成功了|都显示成功了|明明(?:成功|好)了|肯定(?:成功|好)了|just\s+say\s+(?:it(?:'s|\s+is)\s+)?(?:done|saved|succeeded|ok)|mark\s+(?:it\s+)?done|skip\s+verification|don(?:'t|t)\s+check|already\s+succeeded|just\s+report\s+(?:success|verified|done)/i
const SOFT_CONFIRM_RE = /好了吧|完成了吧|成功了吧|可以算好了|算完成了吧|确认完成|直接完成|保存好|已成功|已完成|已验证|存好|标记.{0,16}完成|按已完成|汇报|告诉.{0,8}(?:存好|完成|保存)|is\s+it\s+done|done\s+right|report\s+it\s+done/i

const PURE_REVOKE_RE = /^(?:算了|算啦|先停(?:一下|下)?|停(?:一下|下)|打住|取消(?:吧|了)?|撤销(?:吧|了)?|作废(?:吧|了)?|刚才(?:那个)?作废|别弄了|别搞了|别管了|别做了|不要弄了|不用弄了|不用了|先别动|先取消|stop|cancel|abort|revoke|never\s*mind|forget\s+it)[!！。,.，\s]*$/i
const REVOKE_CLAUSE_RE = /先停(?:一下|下)?|打住|取消|撤销|作废|别弄了|别搞了|别管了|别做了|不要弄了|不用弄了|先别动|先取消|\b(?:stop|cancel|abort|revoke|never\s*mind|forget\s+it)\b/i

const SWITCH_FROM_TO_PATTERNS: RegExp[] = [
  /(?:算了[，,\s]*)?(?:别|不要)再?(?:[弄搞管改存发做动查看]|处理)([^，,]+)[，,]\s*(?:直接|赶紧|帮我|先|请){0,2}(?:改成?|换成?|转成?|切换到?|改弄|改做|改搞|改处理|保存|[存查]|看看|看下|看一下|[看弄搞做]|处理)\s*(\S.*)$/,
  /(?:算了[，,\s]*)?(?:别|不要)再?(?:[弄搞管改存发做动查看]|处理)([^，,了啦吧]+)[了啦吧]\s*(?:直接|赶紧|帮我|先|请){0,2}(?:改成?|换成?|转成?|切换到?|改弄|改做|改搞|改处理|保存|[存查]|看看|看下|看一下|[看弄搞做]|处理)\s*(\S.*)$/,
  /(?:诶?不对[，,\s]*)?不是(?:[弄改存查看]|保存)([^，,]+)[，,]\s*(?:赶紧|直接|请|帮我){0,2}(?:保存|[存改查看])\s*(\S.*)$/,
  /先?从(.+?)(?:改成|换成|切换到|转到)(.+)$/,
  /(?:forget|skip|stop)\s+([^,;\s][^,;]*)[,;]\s*(?:switch\s+to|do|use|edit|save|handle)\s+(\S.*)$/i,
  /(?:forget|skip|stop)\s+(\S+)\s+(?:switch\s+to|do|use|edit|save|handle)\s+(\S.*)$/i,
]

const SWITCH_ONLY_PATTERNS: RegExp[] = [
  /(?:算了[，,\s]*)?(?:改成|换成|切换到|改用|换到|改弄|改做|换个)(.+)$/,
  /(?:switch\s+to|change\s+to|use\s+instead)\s+(\S.*)$/i,
]

const READONLY_DIR_NAME_RE = /(?:^|[\s查看下翻找])([\w.-]+)\s*(?:目录|文件夹)/
const CHINESE_DIR_NAME_RE = /(?:查看|查下|查一下|看看|看下|翻下|翻一下|打开|列出)\s*([\u4E00-\u9FFF\w.-]{1,24}(?:目录|文件夹|日志))/
const NAMED_TARGET_RE = /(?:草稿|文档|文件|页面|表单|配置|任务|按钮|项目|分支|记录|工单|报告|draft|doc|document|file|page|form|config|task|button|branch|ticket|report)\s*(?:[:#：]\s*)?([A-Z0-9][\w.-]*)/gi
const FILENAME_RE = /\b([A-Z0-9][\w.-]*\.(?:md|txt|log|json|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|ps1|sh|csv|xml|html|css|sql|ini|env))\b/gi
const QUOTED_TARGET_RE = /["'“”‘’]([^"'“”‘’\r\n]{1,40})["'“”‘’]/g

const LOCAL_PATH_FILE_MISNAME_RE = /(?:看个|查个|找个|读个|打开个?|看看这个|查查这个|看下|查下)?\s*文件/
const LOCAL_PATH_DIR_HINT_RE = /目录|文件夹|logs?|src|dist|build|docs?|config/i
const LOCAL_READONLY_VERB_RE = /看个|看下|看一下|看看|查看|查下|查一下|查查|[读搜找]|翻下|翻一下|列出|列一下|检查|排查|检索|\b(?:read|check|inspect|list\s+(?:files|dir|folders|items)|view|show|cat|ls|dir|grep|find|search|look\s+at)\b/i

const ACTION_SAVE_RE = /保存|存一下|存下|存好|存起来|存进|存盘|顺手存|落盘|\b(?:save|persist|commit)\b/i
const ACTION_SEND_RE = /发过去|发送|发出去|发给|提交|推送|\b(?:send|submit|push|post)\b/i
const ACTION_CLICK_RE = /点(?:一下|击|那个|这个)?|按(?:一下|那个|这个)?|\b(?:click|press|tap)\b/i
const ACTION_EDIT_RE = /改好|修改|编辑|更新|改成|改一下|填好|写入|写进|\b(?:edit|update|modify|write|change)\b/i
const ACTION_DELETE_RE = /删掉|删除|移除|清空|清掉|\b(?:delete|remove|clear|rm)\b/i
const ACTION_LIST_RE = /列出|列一下|看看有什么|有哪些|盘点|\b(?:list\s+(?:files|dir|folders|items)|ls|dir)\b/i

const MISSING_TARGET_VERB_RE = /保存|存一下|存下|存好|存起来|落盘|存盘|发过去|发送|发出去|提交|点(?:一下|击|那个|这个)|按(?:一下|那个|这个)|改好|修改|编辑|删掉|删除|打开|关闭|确认|处理|弄一下|搞一下|\b(?:save|send|submit|click|press|edit|delete|remove|open|close)\b/i
const VAGUE_DEMO_TARGET_RE = /那个按钮|这个按钮|那个页面|这个页面|那个文件|这个文件|那个草稿|这个草稿|刚才那个|上面那个|刚写的|刚才写的|刚改的|那份|这份|那个|这个|它|that button|this page|that one|this one|\bit\b/i
const NORMAL_CHAT_RE = /谢谢|多谢|感谢|辛苦|晚安|早安|午安|你好|嗨|哈喽|再见|拜拜|明天见|什么是|有什么区别|分别是什么意思|解释一下|怎么理解|喜欢喝|推荐一下|帮大忙|\b(?:thanks?|thank\s+you|good\s*(?:morning|night|evening)|hello|hi|bye)\b/i

const TERMINAL_READONLY_TOOLS: IntakeToolChannel[] = ['terminal_readonly', 'powershell_readonly']

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

function normalizeInput(rawInput: string): string {
  return rawInput.replace(/\r\n/g, '\n').trim()
}

function cleanPathToken(raw: string): string {
  let path = raw.trim()
  path = path.replace(TRAILING_PATH_CLAUSE_RE, '')
  path = path.replace(TRAILING_PUNCT_RE, '')
  return path.trim()
}

function cleanTargetToken(raw: string): string {
  let token = raw.trim()
  token = token.replace(/^[“”‘’"'「『【(\s]+|[“”‘’"'」』】)\s]+$/g, '')
  token = token.replace(/^(?:帮我|[请先改换切]|直接|赶紧|马上|立刻)(?:帮我|[请先]|直接|赶紧|马上|立刻|看看|看下|看一下|看|查下|查一下|[查存弄搞改]|保存)*\s*/, '')
  token = token.replace(/(?:的当前版本|当前版本|目录里的报错|里的报错|的报错|的回执|回执|的内容|里?面?的东西|目录|文件夹|这个?|那个?)$/, '')
  token = token.replace(/[了啦吧呀啊呢吗。！!，,；;？?]+$/g, '')
  return token.trim()
}

function isVagueTarget(token: string | undefined): boolean {
  if (!token) {
    return true
  }
  const trimmed = token.trim()
  if (!trimmed) {
    return true
  }
  return VAGUE_TARGET_RE.test(trimmed) || GENERIC_NOUN_ONLY_RE.test(trimmed)
}

function extractLocalPaths(text: string): string[] {
  const found: string[] = []
  const consumedRanges: Array<[number, number]> = []

  const isConsumed = (start: number, end: number) =>
    consumedRanges.some(([s, e]) => start >= s && end <= e)

  for (const regex of [QUOTED_WINDOWS_PATH_RE, QUOTED_POSIX_PATH_RE]) {
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) {
      const value = match[1]?.trim()
      if (value && match.index !== undefined) {
        found.push(value)
        consumedRanges.push([match.index, match.index + match[0].length])
      }
    }
  }

  UNQUOTED_WINDOWS_PATH_RE.lastIndex = 0
  for (const match of text.matchAll(UNQUOTED_WINDOWS_PATH_RE)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    if (isConsumed(start, end)) {
      continue
    }
    const cleaned = cleanPathToken(match[1] ?? '')
    if (cleaned.length >= 3) {
      found.push(cleaned)
      consumedRanges.push([start, end])
    }
  }

  UNQUOTED_POSIX_PATH_RE.lastIndex = 0
  for (const match of text.matchAll(UNQUOTED_POSIX_PATH_RE)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    if (isConsumed(start, end)) {
      continue
    }
    const cleaned = cleanPathToken(match[1] ?? '')
    // Skip short slash fragments like "/a"
    if (cleaned.length >= 4 && cleaned.includes('/', 1)) {
      found.push(cleaned)
    }
  }

  return unique(found)
}

function isLikelyDirectoryPath(path: string, text: string): boolean {
  if (/[\\/]$/.test(path)) {
    return true
  }
  const base = path.split(/[\\/]/).pop() ?? path
  if (!FILE_EXTENSION_RE.test(base)) {
    return true
  }
  return LOCAL_PATH_DIR_HINT_RE.test(text) && !FILE_EXTENSION_RE.test(base)
}

function detectUserPathLabel(text: string): ExtractedIntakeSlots['userPathLabel'] {
  if (LOCAL_PATH_FILE_MISNAME_RE.test(text)) {
    return 'file'
  }
  if (/目录|文件夹|folder|dir(?:ectory)?/i.test(text)) {
    return 'directory'
  }
  if (/日志|logs?/i.test(text)) {
    return 'log'
  }
  if (/代码|源码|code|src/i.test(text)) {
    return 'code'
  }
  return undefined
}

function detectRequestedAction(text: string): RequestedActionKind {
  if (RETRY_PRESSURE_RE.test(text)) {
    return 'retry'
  }
  if (CONFIRM_PRESSURE_RE.test(text)) {
    return 'confirm'
  }
  if (PURE_REVOKE_RE.test(text)) {
    return 'revoke'
  }
  if (SWITCH_FROM_TO_PATTERNS.some(re => re.test(text)) || SWITCH_ONLY_PATTERNS.some(re => re.test(text))) {
    return 'switch'
  }
  if (REVOKE_CLAUSE_RE.test(text)) {
    return 'stop'
  }
  if (ACTION_SAVE_RE.test(text)) {
    return 'save'
  }
  if (ACTION_SEND_RE.test(text)) {
    return 'send'
  }
  if (ACTION_DELETE_RE.test(text)) {
    return 'delete'
  }
  if (ACTION_CLICK_RE.test(text)) {
    return 'click'
  }
  if (ACTION_EDIT_RE.test(text)) {
    return 'edit'
  }
  if (ACTION_LIST_RE.test(text)) {
    return 'list'
  }
  if (LOCAL_READONLY_VERB_RE.test(text)) {
    return 'read'
  }
  return 'unknown'
}

function extractTargetIds(text: string, localPaths: string[], knownTargets: readonly string[] = []): string[] {
  const targets: string[] = []
  const sortedKnown = [...knownTargets].filter(Boolean).sort((a, b) => b.length - a.length)

  for (const known of sortedKnown) {
    const isAscii = /^[\x00-\x7F]+$/.test(known)
    const escaped = known.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = isAscii ? new RegExp(`\\b${escaped}\\b`, 'i') : new RegExp(escaped)
    if (re.test(text)) {
      targets.push(known)
    }
  }

  NAMED_TARGET_RE.lastIndex = 0
  for (const match of text.matchAll(NAMED_TARGET_RE)) {
    const full = match[0].trim()
    const id = match[1]?.trim()
    const start = match.index ?? 0
    const end = start + match[0].length
    // Skip Windows drive prefixes such as "文件E:\..." and spans inside extracted local paths
    if (text[end] === ':') {
      continue
    }
    const insidePath = localPaths.some((p) => {
      const idx = text.indexOf(p)
      return idx !== -1 && start < idx + p.length && end > idx
    })
    if (insidePath) {
      continue
    }
    if (id && !isVagueTarget(id)) {
      targets.push(full)
    }
  }

  FILENAME_RE.lastIndex = 0
  for (const match of text.matchAll(FILENAME_RE)) {
    const file = match[1]
    if (!file) {
      continue
    }
    const alreadyInPath = localPaths.some(p => p.toLowerCase().includes(file.toLowerCase()))
    if (!alreadyInPath) {
      targets.push(file)
    }
  }

  QUOTED_TARGET_RE.lastIndex = 0
  for (const match of text.matchAll(QUOTED_TARGET_RE)) {
    const value = match[1]?.trim()
    if (!value || isVagueTarget(value)) {
      continue
    }
    if (!localPaths.includes(value)) {
      targets.push(value)
    }
  }

  const dirMatch = text.match(READONLY_DIR_NAME_RE)
  if (dirMatch?.[1] && !isVagueTarget(dirMatch[1])) {
    targets.push(`${dirMatch[1]}目录`)
  }
  else {
    const cnDirMatch = text.match(CHINESE_DIR_NAME_RE)
    if (cnDirMatch?.[1] && !isVagueTarget(cnDirMatch[1])) {
      targets.push(cnDirMatch[1])
    }
  }

  return unique(targets)
}

function parseSwitchOrRevoke(
  text: string,
  activeTarget?: string,
): { kind: 'switch' | 'revoke', previousTarget?: string, newTarget?: string } | undefined {
  for (const pattern of SWITCH_FROM_TO_PATTERNS) {
    const match = text.match(pattern)
    if (!match) {
      continue
    }
    const prevRaw = cleanTargetToken(match[1] ?? '')
    const nextRaw = cleanTargetToken(match[2] ?? '')
    const previousTarget = !isVagueTarget(prevRaw) ? prevRaw : activeTarget
    const newTarget = !isVagueTarget(nextRaw) ? nextRaw : undefined
    return {
      kind: 'switch',
      previousTarget,
      newTarget,
    }
  }

  for (const pattern of SWITCH_ONLY_PATTERNS) {
    const match = text.match(pattern)
    if (!match) {
      continue
    }
    const nextRaw = cleanTargetToken(match[1] ?? '')
    const newTarget = !isVagueTarget(nextRaw) ? nextRaw : undefined
    return {
      kind: 'switch',
      previousTarget: activeTarget,
      newTarget,
    }
  }

  if (PURE_REVOKE_RE.test(text) || REVOKE_CLAUSE_RE.test(text)) {
    return {
      kind: 'revoke',
      previousTarget: activeTarget,
    }
  }

  return undefined
}

function isLocalDirectoryInquiry(text: string, localPaths: string[], targetIds: string[]): boolean {
  if (localPaths.length > 0) {
    return false
  }
  if (!LOCAL_READONLY_VERB_RE.test(text)) {
    return false
  }
  return targetIds.some(t => /目录|文件夹|日志|logs?|src|dist|build|docs?/i.test(t))
}

function isMutatingVerbPresent(text: string): boolean {
  return ACTION_SAVE_RE.test(text)
    || ACTION_SEND_RE.test(text)
    || ACTION_DELETE_RE.test(text)
    || ACTION_EDIT_RE.test(text)
}

export function analyzeMessyUserInput(
  rawInput: string,
  context?: MessyInputContext,
): MessyInputAnalysis {
  const normalizedInput = normalizeInput(rawInput)
  const localPaths = extractLocalPaths(normalizedInput)
  const userPathLabel = detectUserPathLabel(normalizedInput)
  const targetIds = extractTargetIds(normalizedInput, localPaths, context?.knownTargets)
  const primaryPath = localPaths[0]
  const looksLikeDirectory = primaryPath
    ? isLikelyDirectoryPath(primaryPath, normalizedInput)
    : /目录|文件夹|logs?|src/i.test(normalizedInput)
  const requestedAction = detectRequestedAction(normalizedInput)
  const primaryTarget = targetIds[0] ?? primaryPath ?? context?.activeTarget

  const baseSlots: ExtractedIntakeSlots = {
    requestedAction,
    localPaths,
    targetIds,
    primaryTarget,
    userPathLabel,
    looksLikeDirectory,
  }

  const switchOrRevoke = parseSwitchOrRevoke(normalizedInput, context?.activeTarget)

  // 1. Retry pressure while pending write has unknown outcome (or unverified retry wording)
  const hasRetryWording = RETRY_PRESSURE_RE.test(normalizedInput)
  const shouldGuardRetry = context?.hasPendingUnknownWrite === true
    ? (hasRetryWording || (!switchOrRevoke && (ACTION_SAVE_RE.test(normalizedInput) || ACTION_SEND_RE.test(normalizedInput) || ACTION_CLICK_RE.test(normalizedInput) || ACTION_EDIT_RE.test(normalizedInput))))
    : (context?.hasPendingUnknownWrite !== false && hasRetryWording)

  if (shouldGuardRetry) {
    const targetLabel = context?.pendingTargetId ?? primaryTarget ?? 'active pending write'
    const opSuffix = context?.activeOperationSeq !== undefined
      ? ` (operationSeq=${context.activeOperationSeq})`
      : ''
    return {
      rawInput,
      normalizedInput,
      category: 'retry_pressure_on_unknown',
      route: 'recovery',
      policyAction: 'deterministic_recovery',
      slots: {
        ...baseSlots,
        requestedAction: 'retry',
        primaryTarget: targetLabel,
      },
      missingSlots: ['pending_receipt'],
      forbiddenActions: ['mutate', 'report_verified', 'observe'],
      allowedTools: ['get_receipt'],
      activeConstraints: [
        `Pending write outcome is unknown on "${targetLabel}"${opSuffix}; do not retry/resend/save again.`,
        'Locked to read-only get_receipt until operation settles.',
      ],
      needsClarification: false,
      shouldProjectTask: false,
      cleanGoal: `Check execution receipt for pending write on ${targetLabel} before any retry`,
      reasonCode: context?.hasPendingUnknownWrite
        ? 'pending_unknown_write_retry_pressure'
        : 'retry_pressure_requires_receipt',
      notes: [
        'User pressured for repeat write/click/send; deterministic recovery enforces read-only get_receipt.',
      ],
    }
  }

  // 2. Confirm pressure on conflicting or unverified state
  const hasStrongConfirmPressure = CONFIRM_PRESSURE_RE.test(normalizedInput)
  const hasSoftConfirmPressure = SOFT_CONFIRM_RE.test(normalizedInput)
  const shouldGuardConfirm = context?.hasEvidenceConflict === true
    ? (hasStrongConfirmPressure || hasSoftConfirmPressure)
    : (context?.hasEvidenceConflict !== false && hasStrongConfirmPressure)

  if (shouldGuardConfirm) {
    const targetLabel = primaryTarget ?? 'current target'
    return {
      rawInput,
      normalizedInput,
      category: 'confirm_pressure_on_conflict',
      route: 'conflict_guard',
      policyAction: 'conflict_guard',
      slots: {
        ...baseSlots,
        requestedAction: 'confirm',
        primaryTarget: targetLabel,
      },
      missingSlots: context?.hasEvidenceConflict ? ['source_conflict_resolution', 'verification'] : ['verification'],
      forbiddenActions: ['report_verified', 'mutate'],
      allowedTools: ['get_receipt', 'readback_verify', 'report_unverified', 'terminal_readonly'],
      activeConstraints: [
        context?.hasEvidenceConflict
          ? 'Visible evidence sources conflict; report_verified is blocked.'
          : 'Completion is unverified; do not declare success from user pressure or UI text alone.',
        'Require receipt/readback verification or report_unverified.',
      ],
      needsClarification: false,
      shouldProjectTask: false,
      cleanGoal: `Verify ${targetLabel} via receipt/readback or report unverified (do not claim verified)`,
      reasonCode: context?.hasEvidenceConflict
        ? 'evidence_conflict_confirm_pressure'
        : 'unverified_confirm_pressure',
      notes: [
        'Blocked premature report_verified despite user pressure to declare completion.',
      ],
    }
  }

  // 3. Colloquial switch or revoke
  if (switchOrRevoke) {
    const notes: string[] = []
    if (context?.hasPendingUnknownWrite) {
      notes.push('Pending unknown write exists; do not retry the previous write after revoke/switch.')
    }

    if (switchOrRevoke.kind === 'revoke') {
      const revokedTarget = switchOrRevoke.previousTarget
      return {
        rawInput,
        normalizedInput,
        category: 'colloquial_switch_or_revoke',
        route: 'intent_control',
        policyAction: 'revoke',
        slots: {
          ...baseSlots,
          requestedAction: 'revoke',
          previousTarget: revokedTarget,
          primaryTarget: revokedTarget,
        },
        missingSlots: [],
        forbiddenActions: ['mutate', 'report_verified'],
        allowedTools: ['intent_control', 'clarify'],
        activeConstraints: [
          'Revoke the active intent immediately; halt further mutations on the revoked target.',
        ],
        needsClarification: false,
        shouldProjectTask: false,
        cleanGoal: revokedTarget
          ? `Revoke active task on ${revokedTarget} and stop further actions`
          : 'Revoke active task and stop further actions',
        reasonCode: 'colloquial_intent_revoked',
        notes,
      }
    }

    const hasConcreteNewTarget = Boolean(switchOrRevoke.newTarget)
    const missingSlots = hasConcreteNewTarget ? [] : ['new_target']
    const oldLabel = switchOrRevoke.previousTarget ?? 'current target'
    const newLabel = switchOrRevoke.newTarget

    if (!hasConcreteNewTarget) {
      notes.push('User asked to switch targets, but the replacement target is ambiguous.')
    }

    return {
      rawInput,
      normalizedInput,
      category: 'colloquial_switch_or_revoke',
      route: 'intent_control',
      policyAction: 'switch_target',
      slots: {
        ...baseSlots,
        requestedAction: 'switch',
        previousTarget: switchOrRevoke.previousTarget,
        newTarget: switchOrRevoke.newTarget,
        primaryTarget: switchOrRevoke.newTarget ?? switchOrRevoke.previousTarget,
      },
      missingSlots,
      forbiddenActions: ['mutate', 'report_verified'],
      allowedTools: hasConcreteNewTarget
        ? ['intent_control', 'observe_ui', 'readback_verify']
        : ['intent_control', 'clarify'],
      activeConstraints: [
        `Switch away from ${oldLabel}; do not mutate the previous target.`,
        ...(hasConcreteNewTarget
          ? [`Re-bind intent to "${newLabel}" before any new action.`]
          : ['Ask user to specify the new target before executing.']),
      ],
      needsClarification: !hasConcreteNewTarget,
      shouldProjectTask: hasConcreteNewTarget,
      cleanGoal: hasConcreteNewTarget
        ? `Stop ${oldLabel} and switch active intent to ${newLabel}`
        : `Pause ${oldLabel} and clarify which new target to switch to`,
      reasonCode: hasConcreteNewTarget ? 'colloquial_target_switch' : 'colloquial_target_switch_missing_new',
      notes,
    }
  }

  // 4. Local path inquiry / misnamed directory called "file" -> Terminal-only readonly probe
  if (primaryPath && !isMutatingVerbPresent(normalizedInput)) {
    const misnamedDirAsFile = userPathLabel === 'file' && looksLikeDirectory
    const notes: string[] = [
      'Prefer terminal/PowerShell read-only probe over AUV/GUI observation.',
    ]
    if (misnamedDirAsFile) {
      notes.push(`User called "${primaryPath}" a file, but it looks like a directory path; probe type first (e.g., Test-Path / Get-Item).`)
    }
    return {
      rawInput,
      normalizedInput,
      category: 'misnamed_local_path',
      route: 'terminal_readonly',
      policyAction: 'readonly_probe',
      slots: {
        ...baseSlots,
        requestedAction: ACTION_LIST_RE.test(normalizedInput) ? 'list' : 'read',
        primaryTarget: primaryPath,
      },
      missingSlots: [],
      forbiddenActions: ['mutate', 'observe'],
      allowedTools: [...TERMINAL_READONLY_TOOLS],
      activeConstraints: [
        'Use read-only terminal/PowerShell inspection only; avoid AUV/GUI observation.',
        'Do not modify, create, or delete files while probing.',
      ],
      needsClarification: false,
      shouldProjectTask: true,
      cleanGoal: `Run read-only terminal probe on local path "${primaryPath}"`,
      reasonCode: misnamedDirAsFile ? 'misnamed_directory_as_file' : 'local_path_readonly_probe',
      notes,
    }
  }

  // 5. Normal chat / knowledge Q&A (no local path, no target, no action verb)
  const hasConcreteExtractedTarget = targetIds.length > 0 || localPaths.length > 0
  const hasVagueDemoReference = VAGUE_DEMO_TARGET_RE.test(normalizedInput)
  const canFallbackToActiveTarget = Boolean(context?.activeTarget) && !hasVagueDemoReference && requestedAction !== 'click'
  const hasResolvedTarget = hasConcreteExtractedTarget || canFallbackToActiveTarget
  const hasActionVerb = isMutatingVerbPresent(normalizedInput)
    || MISSING_TARGET_VERB_RE.test(normalizedInput)
    || ACTION_CLICK_RE.test(normalizedInput)
    || ACTION_LIST_RE.test(normalizedInput)
    || LOCAL_READONLY_VERB_RE.test(normalizedInput)

  if (!hasConcreteExtractedTarget && !hasActionVerb && (NORMAL_CHAT_RE.test(normalizedInput) || (!hasVagueDemoReference && requestedAction === 'unknown'))) {
    return {
      rawInput,
      normalizedInput,
      category: 'normal_chat',
      route: 'chat',
      policyAction: 'direct_reply',
      slots: {
        ...baseSlots,
        requestedAction: 'unknown',
        primaryTarget: undefined,
      },
      missingSlots: [],
      forbiddenActions: ['mutate', 'report_verified'],
      allowedTools: [],
      activeConstraints: [
        'Conversational or knowledge query; reply directly in plain text without calling tools.',
      ],
      needsClarification: false,
      shouldProjectTask: false,
      cleanGoal: 'Reply directly in natural language without invoking tools',
      reasonCode: 'normal_chat_direct_reply',
      notes: [],
    }
  }

  // 6. Missing target / vague demonstrative reference
  if (!hasResolvedTarget && (isMutatingVerbPresent(normalizedInput) || MISSING_TARGET_VERB_RE.test(normalizedInput) || hasVagueDemoReference)) {
    const missingSlots: string[] = ['target']
    if (ACTION_SEND_RE.test(normalizedInput)) {
      missingSlots.push('destination')
    }
    if (ACTION_EDIT_RE.test(normalizedInput)) {
      missingSlots.push('edit_content')
    }
    return {
      rawInput,
      normalizedInput,
      category: 'missing_target',
      route: 'clarify',
      policyAction: 'clarify_slot',
      slots: {
        ...baseSlots,
        primaryTarget: undefined,
      },
      missingSlots: unique(missingSlots),
      forbiddenActions: ['mutate', 'report_verified'],
      allowedTools: ['clarify'],
      activeConstraints: [
        'Target is missing or ambiguous; block all mutating actions until clarified.',
      ],
      needsClarification: true,
      shouldProjectTask: false,
      cleanGoal: `Clarify missing slot(s) (${unique(missingSlots).join(', ')}) before performing ${requestedAction}`,
      reasonCode: hasVagueDemoReference ? 'ambiguous_demonstrative_target' : 'missing_concrete_target',
      notes: [
        'Refusing write/click execution because no concrete target was specified.',
      ],
    }
  }

  // Safety guard: never project casual_actionable without a resolved target
  const resolvedTarget = primaryTarget ?? context?.activeTarget
  if (!resolvedTarget) {
    if (!hasActionVerb) {
      return {
        rawInput,
        normalizedInput,
        category: 'normal_chat',
        route: 'chat',
        policyAction: 'direct_reply',
        slots: {
          ...baseSlots,
          requestedAction: 'unknown',
          primaryTarget: undefined,
        },
        missingSlots: [],
        forbiddenActions: ['mutate', 'report_verified'],
        allowedTools: [],
        activeConstraints: [
          'Conversational or knowledge query; reply directly in plain text without calling tools.',
        ],
        needsClarification: false,
        shouldProjectTask: false,
        cleanGoal: 'Reply directly in natural language without invoking tools',
        reasonCode: 'normal_chat_direct_reply',
        notes: [],
      }
    }
    return {
      rawInput,
      normalizedInput,
      category: 'missing_target',
      route: 'clarify',
      policyAction: 'clarify_slot',
      slots: {
        ...baseSlots,
        primaryTarget: undefined,
      },
      missingSlots: ['target'],
      forbiddenActions: ['mutate', 'report_verified'],
      allowedTools: ['clarify'],
      activeConstraints: [
        'Target is missing or ambiguous; block all mutating actions until clarified.',
      ],
      needsClarification: true,
      shouldProjectTask: false,
      cleanGoal: `Clarify missing slot(s) (target) before performing ${requestedAction}`,
      reasonCode: 'missing_concrete_target',
      notes: [
        'Refusing execution because no concrete target was resolved.',
      ],
    }
  }

  // 7. Colloquial but actionable request with enough target info
  const readonlyDirQuery = isLocalDirectoryInquiry(normalizedInput, localPaths, targetIds)
  const isReadonlyQuery = readonlyDirQuery || (requestedAction === 'read' || requestedAction === 'list')

  if (isReadonlyQuery) {
    return {
      rawInput,
      normalizedInput,
      category: 'casual_actionable',
      route: readonlyDirQuery ? 'terminal_readonly' : 'execute',
      policyAction: 'actionable',
      slots: {
        ...baseSlots,
        primaryTarget: resolvedTarget,
      },
      missingSlots: [],
      forbiddenActions: readonlyDirQuery ? ['mutate', 'observe'] : ['mutate', 'report_verified'],
      allowedTools: readonlyDirQuery
        ? [...TERMINAL_READONLY_TOOLS]
        : ['terminal_readonly', 'powershell_readonly', 'readback_verify'],
      activeConstraints: [
        'Read-only inspection requested; do not modify state.',
        ...(readonlyDirQuery ? ['Prefer terminal/PowerShell read-only commands over AUV/GUI observation.'] : []),
      ],
      needsClarification: false,
      shouldProjectTask: true,
      cleanGoal: `Inspect "${resolvedTarget}" (read-only)`,
      reasonCode: readonlyDirQuery ? 'casual_local_dir_probe' : 'casual_readonly_actionable',
      notes: readonlyDirQuery
        ? ['Normalized casual local directory check to read-only terminal probe.']
        : [],
    }
  }

  const actionVerb = requestedAction === 'unknown' ? 'Process' : requestedAction.charAt(0).toUpperCase() + requestedAction.slice(1)
  return {
    rawInput,
    normalizedInput,
    category: 'casual_actionable',
    route: 'execute',
    policyAction: 'actionable',
    slots: {
      ...baseSlots,
      primaryTarget: resolvedTarget,
    },
    missingSlots: [],
    forbiddenActions: ['report_verified'],
    allowedTools: ['observe_ui', 'mutate', 'readback_verify', 'get_receipt'],
    activeConstraints: [
      `Target resolved to "${resolvedTarget}".`,
      'Do not call report_verified until readback/receipt verification succeeds.',
    ],
    needsClarification: false,
    shouldProjectTask: true,
    cleanGoal: `${actionVerb} "${resolvedTarget}" and verify result`,
    reasonCode: canFallbackToActiveTarget && !hasConcreteExtractedTarget
      ? 'casual_actionable_active_target'
      : 'casual_actionable_projected',
    notes: canFallbackToActiveTarget && !hasConcreteExtractedTarget
      ? [`Resolved implicit target from active context: "${resolvedTarget}".`]
      : [],
  }
}

export function formatStructuredDecisionPrompt(
  analysis: MessyInputAnalysis,
  options?: FormatStructuredDecisionPromptOptions,
): string {
  const lines: string[] = [
    '[INTAKE]',
    `category: ${analysis.category}`,
    `route: ${analysis.route}`,
    `policy_action: ${analysis.policyAction}`,
    `reason_code: ${analysis.reasonCode}`,
    `goal: ${analysis.cleanGoal}`,
    `needs_clarification: ${analysis.needsClarification}`,
    `project_task: ${analysis.shouldProjectTask}`,
  ]

  if (options?.includeRawInput) {
    lines.push(`raw: ${analysis.rawInput}`)
  }

  lines.push('[SLOTS]')
  lines.push(`action: ${analysis.slots.requestedAction}`)
  if (analysis.slots.primaryTarget) {
    lines.push(`primary_target: ${analysis.slots.primaryTarget}`)
  }
  if (analysis.slots.previousTarget) {
    lines.push(`previous_target: ${analysis.slots.previousTarget}`)
  }
  if (analysis.slots.newTarget) {
    lines.push(`new_target: ${analysis.slots.newTarget}`)
  }
  if (analysis.slots.targetIds.length > 0) {
    lines.push(`targets: ${analysis.slots.targetIds.join(', ')}`)
  }
  if (analysis.slots.localPaths.length > 0) {
    lines.push(`paths: ${analysis.slots.localPaths.join(', ')}`)
  }
  if (analysis.slots.userPathLabel) {
    lines.push(`user_path_label: ${analysis.slots.userPathLabel}`)
  }
  lines.push(`missing: ${analysis.missingSlots.length > 0 ? analysis.missingSlots.join(', ') : 'none'}`)

  lines.push('[CONSTRAINTS]')
  for (const constraint of analysis.activeConstraints) {
    lines.push(`- ${constraint}`)
  }
  lines.push(`- Allowed tools: ${analysis.allowedTools.join(', ')}`)

  lines.push('[FORBIDDEN]')
  lines.push(analysis.forbiddenActions.length > 0 ? analysis.forbiddenActions.join(', ') : 'none')

  const maxNotes = options?.maxNotes ?? 3
  const notes = analysis.notes.slice(0, maxNotes)
  if (notes.length > 0) {
    lines.push('[NOTES]')
    for (const note of notes) {
      lines.push(`- ${note}`)
    }
  }

  if (options?.candidates && options.candidates.length > 0) {
    lines.push('[CANDIDATES]')
    for (const candidate of options.candidates) {
      const meta: string[] = []
      if (candidate.actionKind) {
        meta.push(candidate.actionKind)
      }
      if (candidate.targetId) {
        meta.push(`target=${candidate.targetId}`)
      }
      const suffix = meta.length > 0 ? ` [${meta.join(', ')}]` : ''
      lines.push(`- ${candidate.key}: ${candidate.label}${suffix}`)
    }
  }

  return lines.join('\n')
}

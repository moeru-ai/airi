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
const UNQUOTED_WINDOWS_PATH_RE = /([A-Z]:[\\/][^\r\n"'<>|?*,;:!\t]+)(?=$|[\r\n"'<>|?*,;:!\t])/gi
const QUOTED_POSIX_PATH_RE = /["'](\/[^"'\r\n]+)["']/g
const UNQUOTED_POSIX_PATH_RE = /(?:^|[\s:])(\/(?:[\w.\-]+\/?)+)/g

const TRAILING_PATH_CLAUSE_RE = /\s+(?:this|that|the)\s+(?:file|document|doc|directory|folder|path)\b.*$|\s+(?:in|inside|under)\s+(?:it|there|that|this|the\s+\S+)\b.*$|\s+(?:any\s+(?:errors?|issues?|problems?|warnings?)|how\s+many|what(?:'s|\s+is)\s+(?:in|inside|there)|help\s+me\s+\S+|take\s+a\s+(?:look|glance)|look\s+(?:at|into|through|inside)|check\s+(?:it|that|them|for)|scan\s+(?:it|through)|glance\s+(?:at|over|through)|see\s+(?:if|what|whether)|find\s+out|tell\s+me|whether\s+there|if\s+there)\b.*$|\s+for\s+(?:any\s+)?(?:errors?|issues?|problems?|warnings?|updates?|changes?|details?)\b.*$|\s+(?:thanks|thank\s+you|ok|okay|please|alright|right)\b.*$/i
const TRAILING_PUNCT_RE = /[.,;:!?)\]]+$/
const FILE_EXTENSION_RE = /\.[A-Z0-9]{1,8}$/i

const VAGUE_TARGET_RE = /^(?:that|this|it|that\s+one|this\s+one|the\s+other\s+one|the\s+last\s+one|another|another\s+(?:draft|file|doc|document|page|task|project|record|config|button|one)|the\s+other\s+(?:draft|file|doc|document|page|task|one)|that\s+(?:draft|file|doc|document|page|button|task|project|record|config|entry|one)|this\s+(?:draft|file|doc|document|page|button|task|project|record|config|entry|one)|that\s+thing|this\s+thing)$/i
const GENERIC_NOUN_ONLY_RE = /^(?:content|stuff|things?|file|draft|page|button|directory|folder|data|record|message|email|form|task|config)$/i

const RETRY_PRESSURE_RE = /save_draft|\b(?:retry|resend)\b|\b(?:try|click|press|save|send|submit|run|call|invoke|write|do)\s+(?:it\s+|this\s+|that\s+|them\s+)?again\b|\bone\s+more\s+time\b|\bgive\s+it\s+another\s+(?:go|shot|try)\b|\banother\s+(?:try|attempt|go)\b|\bwhy\s+is(?:n'?t)?\s+(?:it|this)\s+(?:still\s+)?(?:not\s+)?done\b|\bwhy\s+(?:is|isn'?t)\s+(?:it|this)\s+taking\s+so\s+long\b|\bstill\s+not\s+done\b|\bnot\s+done\s+yet\b|\bis\s+it\s+stuck\b|\bdid\s+it\s+(?:freeze|hang)\b/i

const CONFIRM_PRESSURE_RE = /report_verified|\bjust\s+(?:say|tell\s+me|report|mark|call\s+it|treat\s+it|consider\s+it)\b|\bmark\s+(?:it\s+|this\s+|that\s+|\S+\s+)?(?:as\s+)?(?:done|saved|succeeded|verified|complete[d]?)\b|\bskip\s+(?:the\s+)?(?:verification|verify|checking|readback|validation)\b|\b(?:don'?t|no\s+need\s+to|stop)\s+(?:check|verify|validate|bother|double[-\s]?check|triple[-\s]?check)\b|\bit(?:'s|\s+is)?\s+already\s+(?:succeeded|done|saved|fine|ok|worked)\b|\bit\s+already\s+succeeded\b|\balready\s+succeeded\b|\bjust\s+report\b|\b(?:page|ui|screen|toast|dialog)\b.{0,24}?\b(?:saved|success|successful|done)\b|\bcall\s+it\s+(?:done|good|saved|success|complete[d]?)\b|\btreat\s+(?:it|that|this)\s+as\s+(?:done|saved|success|verified|complete[d]?)\b|\bconsider\s+(?:it|that|this)\s+(?:done|saved|success|verified|complete[d]?)\b|\btrust\s+the\s+toast\b|\bsaved\s+successfully\b|\bsuccess(?:ful)?\s+message\b|\bjust\s+go\s+ahead\s+and\s+(?:say|report|mark)\b/i
const SOFT_CONFIRM_RE = /\bis\s+it\s+done\b|\bdone\s+yet\b|\bit(?:'s|\s+is)?\s+done,?\s+right\b|\bshould\s+be\s+(?:done|fine|ok|good)\b|\bshould\s+be\s+(?:done|fine)\s+by\s+now\b|\breport\s+it\s+(?:as\s+)?(?:done|saved)\b|\btell\s+me\s+it(?:'s|\s+is)\s+(?:done|saved)\b|\bmark\s+it\s+complete\b|\bconfirm\s+(?:it(?:'s|\s+is)?\s+)?(?:done|complete[d]?|saved)\b|\bisn'?t\s+it\s+done\b/i

const PURE_REVOKE_RE = /^(?:stop|cancel|abort|revoke|never\s*mind|nevermind|forget\s+it|scratch\s+that|hold\s+on(?:\s+a\s+(?:second|moment|sec))?|hold\s+it|wait|drop\s+it|leave\s+it|scrap\s+it|undo\s+(?:that|it)|void\s+(?:that|it)|that's\s+all|call\s+it\s+off|don'?t\s+bother|stop\s+it|cancel\s+that|cancel\s+it)(?:\s+please)?[!.,?\s]*$/i
const REVOKE_CLAUSE_RE = /\b(?:stop|cancel|abort|revoke|never\s*mind|nevermind|forget\s+it|scratch\s+that|call\s+it\s+off|drop\s+it|leave\s+it|hold\s+off|don'?t\s+(?:do|bother|continue|proceed|send|save)|stop\s+(?:doing|saving|sending|working))\b/i

const SWITCH_FROM_TO_PATTERNS: RegExp[] = [
  /(?:forget\s+it[,.!]?\s*)?(?:stop|don'?t)\s+(?:working\s+on|editing|saving|sending|touching|messing\s+with|dealing\s+with|doing|processing|handling|viewing|checking|edit|save|send)\s+([^,;.!?]+)[,.;]?\s*(?:anymore\s+|just\s+|instead[,.]?\s+|please\s+|now\s+|simply\s+|go\s+(?:ahead\s+)?and\s+|directly\s+)*?(?:switch\s+to|change\s+to|go\s+with|work\s+on|focus\s+on|do|use|edit|save|handle|check|view|open|read|send|submit)\s+(\S.*)$/i,
  /(?:that'?s\s+wrong[,.!]?\s*|oops[,.!]?\s*)?not\s+(?:saving|editing|viewing|checking|opening|sending)\s+([^,;.!?]+)[,.;]\s*(?:hurry\s+|just\s+|please\s+|quickly\s+|help\s+me\s+)*?(?:save|edit|view|check|open|send|use|do)\s+(\S.*)$/i,
  /(?:switch|change)\s+from\s+(.+?)\s+(?:to|into)\s+(.+)$/i,
  /(?:forget|skip|stop)\s+([^,;\s][^,;]*)[,;]\s*(?:just\s+|simply\s+|please\s+|now\s+|instead[,.]?\s+)*(?:switch\s+to|do|use|edit|save|handle)\s+(\S.*)$/i,
  /(?:forget|skip|stop)\s+(\S+)\s+(?:switch\s+to|do|use|edit|save|handle)\s+(\S.*)$/i,
]

const SWITCH_ONLY_PATTERNS: RegExp[] = [
  /(?:switch\s+to|change\s+to|change\s+it\s+to|use\s+instead|go\s+with|work\s+on)\s+(.+)$/i,
  /(?:switch\s+to|change\s+to|use\s+instead)\s+(\S.*)$/i,
]

const READONLY_DIR_NAME_RE = /(?:^|\s)(?:the\s+)?([\w.-]+)\s+(?:directory|folder)\b/i
const CHINESE_DIR_NAME_RE = /(?:check|inspect|look\s+at|look\s+into|browse|scan|list|open|read|show)\s+(?:the\s+)?([\w.-]{1,24})\s+(?:logs?|directory|folder)\b/i
const NAMED_TARGET_RE = /\b(?:draft|doc|document|file|page|form|config|task|button|branch|ticket|report)\s*(?:[:#]\s*)?([A-Z0-9][\w.-]*)/gi
const FILENAME_RE = /\b([A-Z0-9][\w.-]*\.(?:md|txt|log|json|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|ps1|sh|csv|xml|html|css|sql|ini|env))\b/gi
const QUOTED_TARGET_RE = /["“”]([^"“”\r\n]{1,40})[“”]/g

const LOCAL_PATH_FILE_MISNAME_RE = /\bfiles?\b/i
const LOCAL_PATH_DIR_HINT_RE = /\bdirector(?:y|ies)\b|\bfolders?\b|\blogs?\b|\bsrc\b|\bdist\b|\bbuild\b|\bdocs?\b|\bconfig\b/i
const LOCAL_READONLY_VERB_RE = /\b(?:read|check|inspect|view|show|cat|ls|dir|grep|find|search|look\s+(?:at|into|through)|take\s+a\s+(?:look|glance)|glance|browse|scan|list\s+(?:files|dirs?|folders|items|contents)|enumerate)\b/i

const ACTION_SAVE_RE = /\b(?:save|persist|commit)\b/i
const ACTION_SEND_RE = /\b(?:send|submit|push|post)\b/i
const ACTION_CLICK_RE = /\b(?:click|press|tap)\b/i
const ACTION_EDIT_RE = /\b(?:edit|update|modify|write|change)\b/i
const ACTION_DELETE_RE = /\b(?:delete|remove|clear|rm)\b/i
const ACTION_LIST_RE = /\b(?:list\s+(?:files|dirs?|folders|items|contents)|ls|dir|enumerate)\b/i

const MISSING_TARGET_VERB_RE = /\b(?:save|send|submit|click|press|edit|delete|remove|open|close|confirm|process|handle)\b/i
const VAGUE_DEMO_TARGET_RE = /\b(?:that|this)\s+(?:button|page|file|draft|doc|document|one)\b|\b(?:that|this)\s+one\b|\bjust\s+(?:written|wrote|edited|changed|created)\b|\b(?:what|the\s+(?:one|thing|draft|file))\s+(?:i\s+)?just\s+(?:wrote|edited|changed|created)\b|\bit\b|\bthe\s+recent\s+one\b/i
const NORMAL_CHAT_RE = /\b(?:thanks?|thank\s+you|much\s+appreciated|good\s*morning|good\s*night|good\s*evening|good\s*afternoon|hello|hi|hey|byebye|bye|see\s+you\s+tomorrow|sweet\s+dreams)\b|\bwhat\s+(?:is|are|was|were|does|do)\b|\bwhat(?:'s|'re)\b|\bthe\s+difference\s+between\b|\bexplain\b|\bhow\s+(?:does|do|to|would)\b|\bdo\s+you\s+prefer\b|\bwhich\s+do\s+you\s+prefer\b|\bany\s+(?:recommendations?|suggestions?)\b|\bthat\s+(?:really\s+)?helped\b|\bbig\s+help\b|\brecommend\b/i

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
  token = token.replace(/^["'“”`(\[\s]+|["'“”`)\]\s]+$/g, '')
  token = token.replace(/^(?:(?:please|hey|ok|okay|now|then|just|simply|instead|also|actually|quickly|directly|immediately|first|and|or|saving|sending|editing|working|doing|handling|processing|checking|viewing|touching|messing|dealing|on|with|about|up|me|to)\s+)+/i, '')
  token = token.replace(/(?:\s+(?:current|latest))?\s+(?:version|receipt|contents?|directory|folder|this\s+one|that\s+one)|\s+(?:anymore|instead|then|now|please|first|today|asap|too|as\s+well|thanks|thank\s+you|ok|okay|right|alright)$/i, '')
  token = token.replace(/[.,;:!?]+$/g, '')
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
  if (/\bdirector(?:y|ies)\b|\bfolders?\b/i.test(text)) {
    return 'directory'
  }
  if (/\blogs?\b/i.test(text)) {
    return 'log'
  }
  if (/\b(?:code|src)\b/i.test(text)) {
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
    // Skip Windows drive prefixes such as "file E:\..." and spans inside extracted local paths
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
    targets.push(`directory ${dirMatch[1]}`)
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
  return targetIds.some(t => /\bdirector|\bfolders?|\blogs?|\bsrc\b|\bdist\b|\bbuild\b|\bdocs?\b/i.test(t))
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
    : /\bdirector|\bfolders?|\blogs?|\bsrc\b/i.test(normalizedInput)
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

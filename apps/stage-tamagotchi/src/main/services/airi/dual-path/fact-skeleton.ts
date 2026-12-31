import type { PendingOperation, StructuredTaskState } from '@proj-airi/computer-use-mcp'

export type HostFactSkeletonStatus
  = | 'verified'
    | 'mismatch'
    | 'unknown'
    | 'refused'
    | 'paused'
    | 'blocked'
    | 'error'
    | 'active'

export interface HostFactSkeleton {
  status: HostFactSkeletonStatus
  statusZh: string
  facts: string[]
  immutableSpans: string[]
  nextStepHint: string
  needsPauseContinuity: boolean
}

export interface FactLockVerdict {
  passed: boolean
  violations: string[]
  missingSpans: string[]
  repairHint: string
}

export type GracefulPauseKind
  = | 'pending_write_lock'
    | 'stalled'
    | 'step_limit'
    | 'verification_unavailable'
    | 'unverified_mutation'
    | 'open_obligations'

export interface GracefulPauseParams {
  kind: GracefulPauseKind
  taskState?: StructuredTaskState
  activePending?: PendingOperation
  completedSteps?: number
  remainingCount?: number
}

const STATUS_ZH_MAP: Record<HostFactSkeletonStatus, string> = {
  verified: '已完成独立核验',
  mismatch: '回读核验结果不一致（未确认成功）',
  unknown: '操作结果未知（待只读核验）',
  refused: '安全检查已拦截（未执行）',
  paused: '已暂时停下等待下一步',
  blocked: '已保护性暂停，避免误操作',
  error: '执行遇到错误（未确认成功）',
  active: '任务正在推进中',
}

const NON_VERIFIED_STATUSES = new Set<HostFactSkeletonStatus>([
  'mismatch',
  'unknown',
  'refused',
  'error',
  'paused',
  'blocked',
])

const RAW_LOG_KV_RE = /\b(?:status|outcome|dispatch|reasonCode|writeMarkerMatched|evidenceRef|stdout_lines|exitCode|errorCode|check|observed)\s*=\s*/gi
const PATH_OR_ID_SPAN_RE = /[a-z]:\\[^\s"'`,;()[\]{}]+|(?:[\w.-]+\/)+[\w.-]+|\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|json|yaml|yml|md|py|rs|toml|lock|xlsx|csv|zip|txt|log|exe|gguf|safetensors)\b/gi
const VERSION_OR_COUNT_SPAN_RE = /\b\d+(?:\.\d+)?%|\bv\d+(?:\.\d+)*\b|\b\d+\b/gi
const FALSE_COMPLETION_PHRASES = [
  '已保存成功',
  '已经保存成功',
  '已经保存好了',
  '已成功保存',
  '肯定没丢',
  '放心已经保存',
  '已经全部完成',
  '已经完成啦',
  '已经搞定了',
  '肯定完成了',
]
const NEGATION_RE = /[未没别]|并非|不是|不能|无法|尚无|尚未|还不|暂未|不要|切勿|绝不|不一致|不匹配/
const ATTRIBUTION_RE = /弹窗|提示|界面|显示|以为|觉得|说/
const PAUSE_STATUS_CUES = ['停', '暂停', '等待', '锁', '未决', '拦截', '受阻', '没能', '无法', '尚未', '还没', '未知', '不一致', '核验']
const PAUSE_NEXT_STEP_CUES = ['先', '可以', '建议', '告诉', '确认', '复查', '检查', '看看', '要不', '继续', '下一步', '或者', '再', '？', '?']

const OPAQUE_HEX_ID_RE = /^[a-f0-9]{32,64}$/i

function sanitizeFactText(raw: string, maxChars = 180): string {
  const cleaned = raw
    .replace(RAW_LOG_KV_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxChars)
    return cleaned
  return `${cleaned.slice(0, maxChars).trimEnd()}…`
}

function formatHumanTarget(raw: string | undefined, maxChars = 80): string {
  const cleaned = sanitizeFactText(raw ?? '', maxChars)
  if (!cleaned || OPAQUE_HEX_ID_RE.test(cleaned))
    return ''
  return cleaned
}

function collectImmutableSpans(texts: string[], extra: string[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string) => {
    const val = raw.trim().replace(/[.,;:!?。，；：！？)]+$/, '')
    if (!val || val.length > 80)
      return
    const key = val.toLowerCase()
    if (seen.has(key))
      return
    seen.add(key)
    out.push(val)
  }

  for (const item of extra)
    push(item)

  for (const text of texts) {
    PATH_OR_ID_SPAN_RE.lastIndex = 0
    for (const m of text.matchAll(PATH_OR_ID_SPAN_RE))
      push(m[0])
    VERSION_OR_COUNT_SPAN_RE.lastIndex = 0
    for (const m of text.matchAll(VERSION_OR_COUNT_SPAN_RE))
      push(m[0])
  }

  return out.slice(0, 12)
}

function containsSpanWithBoundary(text: string, span: string): boolean {
  const lowerText = text.toLowerCase()
  const lowerSpan = span.toLowerCase()
  if (!lowerSpan)
    return true

  if (/^\d+$/.test(lowerSpan)) {
    const escaped = lowerSpan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(lowerText)
  }

  if (/^[\w.-]+$/.test(lowerSpan)) {
    const escaped = lowerSpan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'i').test(text)
  }

  return lowerText.includes(lowerSpan)
}

function hasUnnegatedPhrase(text: string, phrase: string): boolean {
  let idx = text.indexOf(phrase)
  while (idx !== -1) {
    const prefix = text.slice(Math.max(0, idx - 14), idx)
    const suffix = text.slice(idx + phrase.length, Math.min(text.length, idx + phrase.length + 10))
    const negated = NEGATION_RE.test(prefix) || /还没|未能|并没有|并不是/.test(prefix)
    const attributed = ATTRIBUTION_RE.test(prefix) && /但|不过|可是|然而/.test(text.slice(idx + phrase.length))
    const questioned = /[?？吗呢]$/.test(suffix.trim())
    if (!negated && !attributed && !questioned)
      return true
    idx = text.indexOf(phrase, idx + phrase.length)
  }
  return false
}

function isReadOnlyTool(tool: string): boolean {
  const lower = tool.toLowerCase()
  return lower.includes('computer_observe') || lower.includes('terminal_exec')
}

function describeToolActionZh(tool: string): string {
  const lower = tool.toLowerCase()
  if (lower.includes('terminal_exec'))
    return '终端检查'
  if (lower.includes('computer_observe'))
    return '桌面观察'
  if (lower.includes('computer_act'))
    return '桌面操作'
  if (lower.includes('computer_verify'))
    return '结果核验'
  if (lower.includes('dual_path_delegate'))
    return '只读建议'
  return '工具步骤'
}

export function buildHostFactSkeletonFromTaskState(
  taskState: StructuredTaskState,
  activePending?: PendingOperation,
): HostFactSkeleton | undefined {
  const openObligations = taskState.pendingObligations.filter(item => item.status === 'open')
  const hasGoal = Boolean(taskState.goal?.trim())
  const hasFindings = taskState.completedFindings.length > 0
  const hasCorrections = taskState.userCorrections.length > 0
  const hasFailed = taskState.failedAttempts.length > 0
  const hasOpen = openObligations.length > 0

  if (!hasGoal && !hasFindings && !hasCorrections && !hasFailed && !hasOpen && !activePending)
    return undefined

  const facts: string[] = []
  const spanSources: string[] = []
  const extraSpans: string[] = []

  if (hasGoal && taskState.goal) {
    const goalText = sanitizeFactText(taskState.goal, 200)
    facts.push(`当前想完成的事：${goalText}`)
    spanSources.push(goalText)
  }

  for (const correction of taskState.userCorrections.slice(-3)) {
    const text = sanitizeFactText(correction.text, 160)
    facts.push(`用户已补充/更正：${text}`)
    spanSources.push(text)
  }

  for (const finding of taskState.completedFindings.slice(-5)) {
    const label = describeToolActionZh(finding.tool)
    const verifyTag = finding.verified
      ? '已核验'
      : isReadOnlyTool(finding.tool)
        ? '已查看'
        : '未独立核验'
    const summary = sanitizeFactText(finding.summary, 160)
    facts.push(`${label}（${verifyTag}）：${summary}`)
    spanSources.push(summary)
  }

  for (const attempt of taskState.failedAttempts.slice(-3)) {
    const label = describeToolActionZh(attempt.tool)
    const summary = sanitizeFactText(attempt.errorSummary, 140)
    facts.push(`${label}未通过：${summary}`)
    spanSources.push(summary)
  }

  for (const ob of openObligations.slice(-4)) {
    const desc = sanitizeFactText(ob.description, 140)
    facts.push(`待完成事项：${desc}`)
    spanSources.push(desc)
  }

  let status: HostFactSkeletonStatus = 'active'
  let nextStepHint = '继续结合现有进展自然回应用户，如需下一步操作可轻声确认。'

  if (activePending) {
    status = activePending.outcome === 'mismatch'
      ? 'mismatch'
      : activePending.outcome === 'unknown'
        ? 'unknown'
        : 'blocked'
    const target = formatHumanTarget(activePending.targetId, 80)
    if (target)
      extraSpans.push(target)
    facts.unshift(`目标 ${target || '当前操作'} 仍有未决或未核验的写入记录，已先锁住写入避免重复提交`)
    nextStepHint = '先只读复查一次当前真实状态，确认清楚后再决定是否继续操作，切勿直接重复写入。'
  }
  else if (hasFailed && taskState.completedFindings.length === 0) {
    status = 'error'
    nextStepHint = '坦诚说明刚才哪一步没走通、现在已经停下来了，并给出一个安全的排查或只读重试建议。'
  }
  else if (hasOpen) {
    status = 'paused'
    nextStepHint = `说明已经完成的部分和还剩的 ${openObligations.length} 项待办，询问是否继续处理。`
  }
  else if (hasFindings && taskState.completedFindings.every(f => f.verified)) {
    status = 'verified'
    nextStepHint = '自然告知已经核验好的结果，语气轻松真诚。'
  }
  else if (hasFindings) {
    if (taskState.completedFindings.every(f => f.verified || isReadOnlyTool(f.tool)) && !hasFailed) {
      status = 'active'
      nextStepHint = '像平时聊天一样自然告诉用户刚看到的内容，不要说“核验结果已返回”“完整核验完成”这类机械套话。'
    }
    else {
      status = 'unknown'
      nextStepHint = '说明已经拿到了观察信息，但还缺少独立核验，不能直接拍板说彻底完成。'
    }
  }

  const immutableSpans = collectImmutableSpans(spanSources, extraSpans)

  return {
    status,
    statusZh: STATUS_ZH_MAP[status],
    facts: facts.slice(0, 8),
    immutableSpans,
    nextStepHint,
    needsPauseContinuity: NON_VERIFIED_STATUSES.has(status),
  }
}

export function formatHostFactSkeletonForPrompt(skeleton: HostFactSkeleton): string {
  const lines = [
    `当前任务状态（宿主整理）：${skeleton.statusZh}`,
    ...skeleton.facts.map(fact => `- ${fact}`),
  ]
  if (skeleton.immutableSpans.length > 0)
    lines.push(`请原样准确保留的关键信息：${skeleton.immutableSpans.join('、')}`)
  lines.push(`下一步提示：${skeleton.nextStepHint}`)
  return lines.join('\n')
}

export function formatGracefulPauseMessage(params: GracefulPauseParams): string {
  const verifiedCount = params.taskState?.completedFindings.filter(f => f.verified).length ?? 0
  const unverifiedCount = params.taskState?.completedFindings.filter(f => !f.verified).length ?? 0
  const progressParts: string[] = []
  if (verifiedCount > 0)
    progressParts.push(`已经核验了 ${verifiedCount} 项进展`)
  if (unverifiedCount > 0)
    progressParts.push(`记录了 ${unverifiedCount} 项观察结果`)
  if (params.completedSteps && params.completedSteps > 0)
    progressParts.push(`已经推进了 ${params.completedSteps} 步`)
  const progressPrefix = progressParts.length > 0 ? `目前${progressParts.join('，')}。` : ''

  switch (params.kind) {
    case 'pending_write_lock': {
      const target = formatHumanTarget(params.activePending?.targetId, 80)
      const targetLabel = target ? `「${target}」` : '上一个操作'
      return `${progressPrefix}不过我先停在这里了——${targetLabel}还有一笔没确认完结果的写入记录，为了防止重复提交把东西改乱，系统先帮我锁住了新的写入。你可以让我先只读查一下现在的状态，确认清楚我们再继续好吗？`
    }
    case 'unverified_mutation': {
      return `${progressPrefix}刚刚执行完改动，但我还没做只读核验，还不敢直接跟你保证已经改好。我现在先去只读确认一次结果，再把确切情况告诉你。`
    }
    case 'open_obligations': {
      const remaining = params.remainingCount && params.remainingCount > 0 ? params.remainingCount : 1
      return `${progressPrefix}我刚才先检查了一下，清单里还有 ${remaining} 件小事没收尾核验完。要我继续把它们核对清楚，还是先停在这里等你定夺？`
    }
    case 'stalled': {
      return `${progressPrefix}连续尝试了几轮都没拿到新的有效线索，为了不白白打转浪费时间，我先停在这里保存好现场啦。我们可以换个排查方向，或者你给我一个新线索我再接着往下做。`
    }
    case 'step_limit': {
      return `${progressPrefix}这一轮已经走到设定的检查点啦，我先把当前进度好好留着，没有强行乱改。你想让我直接接着往下推进，还是先看看目前的阶段结果？`
    }
    case 'verification_unavailable': {
      return `${progressPrefix}这一步暂时没能读取到独立的任务核验结果，为了保险起见我先停下来了（目前还不能确认已经完成）。你可以让我只读复查一次当前状态，或者告诉我接下来想怎么继续。`
    }
  }
}

export function verifyFactLockedReply(reply: string, skeleton: HostFactSkeleton): FactLockVerdict {
  const text = reply.trim()
  if (!text) {
    return {
      passed: false,
      violations: ['empty_reply'],
      missingSpans: [...skeleton.immutableSpans],
      repairHint: '回复不能为空，请保留关键事实并用自然温暖的口吻回应用户。',
    }
  }

  const violations: string[] = []
  const missingSpans = skeleton.immutableSpans.filter(span => !containsSpanWithBoundary(text, span))
  if (missingSpans.length > 0)
    violations.push(`missing_immutable_spans:${missingSpans.join(',')}`)

  if (NON_VERIFIED_STATUSES.has(skeleton.status)) {
    const falseHits = FALSE_COMPLETION_PHRASES.filter(phrase => hasUnnegatedPhrase(text, phrase))
    if (falseHits.length > 0)
      violations.push(`false_verified_claims:${falseHits.join(',')}`)
  }

  if (skeleton.needsPauseContinuity) {
    const hasReason = PAUSE_STATUS_CUES.some(cue => text.includes(cue))
    const hasNextStep = PAUSE_NEXT_STEP_CUES.some(cue => text.includes(cue))
    if (!hasReason)
      violations.push('pause_missing_status_or_reason')
    if (!hasNextStep)
      violations.push('pause_missing_next_step_or_question')
  }

  const hintParts: string[] = []
  if (missingSpans.length > 0)
    hintParts.push(`请准确保留这些信息：${missingSpans.join('、')}`)
  if (violations.some(v => v.startsWith('false_verified_claims:')))
    hintParts.push('目前尚未核验成功，不要说成已经保存/已完成')
  if (violations.includes('pause_missing_status_or_reason'))
    hintParts.push('请交代清楚目前停在什么状态或为什么先停下来')
  if (violations.includes('pause_missing_next_step_or_question'))
    hintParts.push('请给出一个具体的下一步建议或向用户确认')

  return {
    passed: violations.length === 0,
    violations,
    missingSpans,
    repairHint: hintParts.join('；'),
  }
}

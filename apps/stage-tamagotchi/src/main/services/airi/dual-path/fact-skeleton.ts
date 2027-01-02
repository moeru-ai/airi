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
  statusLabel: string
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

const STATUS_LABEL_MAP: Record<HostFactSkeletonStatus, string> = {
  verified: 'Independently verified',
  mismatch: 'Readback verification mismatch (success not confirmed)',
  unknown: 'Operation outcome unknown (read-only verification pending)',
  refused: 'Blocked by safety checks (not executed)',
  paused: 'Temporarily paused awaiting the next step',
  blocked: 'Protectively paused to avoid accidental actions',
  error: 'Execution hit an error (success not confirmed)',
  active: 'Task is in progress',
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
  'saved successfully',
  'was saved successfully',
  'has been saved',
  'successfully saved',
  'not lost',
  'rest assured it is saved',
  'all fully completed',
  'already completed',
  'all done',
  'definitely completed',
]
const NEGATION_RE = /\b(?:not|no|never|cannot|can't|don't|didn't|doesn't|isn't|wasn't|without|yet|inconsistent|mismatch|incompatible)\b/i
const ATTRIBUTION_RE = /\b(?:toast|dialog|popup|banner|notification|ui|displayed?|showed?|shown|assumed|thought|said|says|claimed)\b/i
const PAUSE_STATUS_CUES = ['paused', 'pause', 'stop', 'stopped', 'halt', 'wait', 'waiting', 'lock', 'locked', 'pending', 'blocked', 'intercept', 'interrupt', 'refused', 'unable', 'could not', 'can\'t', 'not yet', 'still unknown', 'unknown', 'mismatch', 'inconsistent', 'verif']
const PAUSE_NEXT_STEP_CUES = ['let me', 'shall i', 'should i', 'can i', 'could i', 'want me', 'feel free', 'suggest', 'recommend', 'tell me', 'confirm', 'recheck', 're-check', 'check again', 'look again', 'review', 'continue', 'next step', 'or ', '?']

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
    const val = raw.trim().replace(/[.,;:!?)\s]+$/, '')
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
    const prefix = text.slice(Math.max(0, idx - 20), idx)
    const suffix = text.slice(idx + phrase.length, Math.min(text.length, idx + phrase.length + 10))
    const negated = NEGATION_RE.test(prefix)
    const attributed = ATTRIBUTION_RE.test(prefix) && /\b(?:but|however|though|although|yet)\b/i.test(text.slice(idx + phrase.length))
    const questioned = /\?\s*$/.test(suffix.trim())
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

function describeToolAction(tool: string): string {
  const lower = tool.toLowerCase()
  if (lower.includes('terminal_exec'))
    return 'Terminal check'
  if (lower.includes('computer_observe'))
    return 'Desktop observation'
  if (lower.includes('computer_act'))
    return 'Desktop action'
  if (lower.includes('computer_verify'))
    return 'Result verification'
  if (lower.includes('dual_path_delegate'))
    return 'Read-only advice'
  return 'Tool step'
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
    facts.push(`Current goal: ${goalText}`)
    spanSources.push(goalText)
  }

  for (const correction of taskState.userCorrections.slice(-3)) {
    const text = sanitizeFactText(correction.text, 160)
    facts.push(`User added/corrected: ${text}`)
    spanSources.push(text)
  }

  for (const finding of taskState.completedFindings.slice(-5)) {
    const label = describeToolAction(finding.tool)
    const verifyTag = finding.verified
      ? 'verified'
      : isReadOnlyTool(finding.tool)
        ? 'viewed'
        : 'not independently verified'
    const summary = sanitizeFactText(finding.summary, 160)
    facts.push(`${label} (${verifyTag}): ${summary}`)
    spanSources.push(summary)
  }

  for (const attempt of taskState.failedAttempts.slice(-3)) {
    const label = describeToolAction(attempt.tool)
    const summary = sanitizeFactText(attempt.errorSummary, 140)
    facts.push(`${label} failed: ${summary}`)
    spanSources.push(summary)
  }

  for (const ob of openObligations.slice(-4)) {
    const desc = sanitizeFactText(ob.description, 140)
    facts.push(`Pending item: ${desc}`)
    spanSources.push(desc)
  }

  let status: HostFactSkeletonStatus = 'active'
  let nextStepHint = 'Continue responding naturally based on existing progress; gently confirm before any next action.'

  if (activePending) {
    status = activePending.outcome === 'mismatch'
      ? 'mismatch'
      : activePending.outcome === 'unknown'
        ? 'unknown'
        : 'blocked'
    const target = formatHumanTarget(activePending.targetId, 80)
    if (target)
      extraSpans.push(target)
    facts.unshift(`Target ${target || 'the current operation'} still has an unresolved or unverified write record; writes are locked first to avoid a duplicate submission`)
    nextStepHint = 'First re-check the current real state with a read-only call; only decide whether to continue after confirming. Never repeat the write directly.'
  }
  else if (hasFailed && taskState.completedFindings.length === 0) {
    status = 'error'
    nextStepHint = 'Honestly explain which step just failed and that things are now paused, and offer a safe debugging or read-only retry suggestion.'
  }
  else if (hasOpen) {
    status = 'paused'
    nextStepHint = `Explain what has been completed and the ${openObligations.length} remaining item(s), and ask whether to continue.`
  }
  else if (hasFindings && taskState.completedFindings.every(f => f.verified)) {
    status = 'verified'
    nextStepHint = 'Naturally share the verified results in a relaxed, sincere tone.'
  }
  else if (hasFindings) {
    if (taskState.completedFindings.every(f => f.verified || isReadOnlyTool(f.tool)) && !hasFailed) {
      status = 'active'
      nextStepHint = 'Tell the user what was just observed naturally, as in a normal chat; avoid robotic boilerplate like "verification results returned" or "verification fully completed".'
    }
    else {
      status = 'unknown'
      nextStepHint = 'Explain that observation info was gathered but independent verification is still missing; do not declare full completion yet.'
    }
  }

  const immutableSpans = collectImmutableSpans(spanSources, extraSpans)

  return {
    status,
    statusLabel: STATUS_LABEL_MAP[status],
    facts: facts.slice(0, 8),
    immutableSpans,
    nextStepHint,
    needsPauseContinuity: NON_VERIFIED_STATUSES.has(status),
  }
}

export function formatHostFactSkeletonForPrompt(skeleton: HostFactSkeleton): string {
  const lines = [
    `Current task status (host-curated): ${skeleton.statusLabel}`,
    ...skeleton.facts.map(fact => `- ${fact}`),
  ]
  if (skeleton.immutableSpans.length > 0)
    lines.push(`Key information to preserve exactly as-is: ${skeleton.immutableSpans.join(', ')}`)
  lines.push(`Next step hint: ${skeleton.nextStepHint}`)
  return lines.join('\n')
}

export function formatGracefulPauseMessage(params: GracefulPauseParams): string {
  const verifiedCount = params.taskState?.completedFindings.filter(f => f.verified).length ?? 0
  const unverifiedCount = params.taskState?.completedFindings.filter(f => !f.verified).length ?? 0
  const progressParts: string[] = []
  if (verifiedCount > 0)
    progressParts.push(`verified ${verifiedCount} item(s) so far`)
  if (unverifiedCount > 0)
    progressParts.push(`recorded ${unverifiedCount} observation(s)`)
  if (params.completedSteps && params.completedSteps > 0)
    progressParts.push(`advanced ${params.completedSteps} step(s)`)
  const progressPrefix = progressParts.length > 0 ? `So far: ${progressParts.join(', ')}. ` : ''

  switch (params.kind) {
    case 'pending_write_lock': {
      const target = formatHumanTarget(params.activePending?.targetId, 80)
      const targetLabel = target ? `"${target}"` : 'The previous operation'
      return `${progressPrefix}I stopped here for now — ${targetLabel} still has a write whose outcome was never confirmed. To prevent a duplicate submission from messing things up, the system has locked new writes for me. Would you like me to first check the current state read-only, and we continue once it's clear?`
    }
    case 'unverified_mutation': {
      return `${progressPrefix}The change was just executed, but I have not run a read-only verification yet, so I can't promise it is done. I'll go read-only-verify the result now and then tell you exactly what happened.`
    }
    case 'open_obligations': {
      const remaining = params.remainingCount && params.remainingCount > 0 ? params.remainingCount : 1
      return `${progressPrefix}I checked just now and ${remaining} small item(s) are still unverified on the checklist. Shall I keep verifying them, or pause here for your call?`
    }
    case 'stalled': {
      return `${progressPrefix}Several rounds of attempts produced no new useful leads. To avoid spinning and wasting time, I paused here and preserved the current state. We can try a different angle, or give me a new lead and I'll continue.`
    }
    case 'step_limit': {
      return `${progressPrefix}This round reached the configured checkpoint. I've safely kept the current progress without forcing changes. Should I push straight on, or review the stage results first?`
    }
    case 'verification_unavailable': {
      return `${progressPrefix}I couldn't read an independent task-verification result for this step, so I paused to be safe (completion is not confirmed yet). You can have me re-check the current state read-only, or tell me how you'd like to continue.`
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
      repairHint: 'The reply must not be empty; keep the key facts and respond to the user in a natural, warm tone.',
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
    hintParts.push(`Keep exactly this information: ${missingSpans.join(', ')}`)
  if (violations.some(v => v.startsWith('false_verified_claims:')))
    hintParts.push('Verification has not succeeded yet; do not claim it is already saved/completed')
  if (violations.includes('pause_missing_status_or_reason'))
    hintParts.push('Clearly state what state things are paused in or why you stopped first')
  if (violations.includes('pause_missing_next_step_or_question'))
    hintParts.push('Give a concrete next-step suggestion or confirm with the user')

  return {
    passed: violations.length === 0,
    violations,
    missingSpans,
    repairHint: hintParts.join('; '),
  }
}

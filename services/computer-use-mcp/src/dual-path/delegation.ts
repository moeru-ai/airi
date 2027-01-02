import type {
  DecisionInputSnapshot,
  DelegationAdvice,
  DelegationBinding,
  DelegationPacket,
  StateRevision,
  TaskScope,
} from './types'

export interface ExternalEgressPolicy {
  enabled: boolean
  allowedProjects?: string[]
  allowedSessions?: string[]
  allowedTasks?: string[]
  allowHistory?: boolean
  allowPaths?: boolean
  allowMemory?: boolean
  allowCredentials?: boolean
  maxAdviceAgeMs?: number
}

export interface DelegationValidationResult {
  valid: boolean
  reason?: string
  advice?: DelegationAdvice
}

const WINDOWS_PATH_RE = /[A-Z]:[\\/][^\s"'<>|;,)\]]+/gi
const POSIX_PATH_RE = /(^|[\s"'(=:,;[])(\/(?:home|Users|root|etc|var|tmp|opt|usr|mnt|media|proc|sys|srv|private|Volumes)(?:\/[^\s"'<>|;,)\]]*)?|\/[\w.-]+(?:\/[\w.-]+)+)/g
const CREDENTIAL_KV_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|credential|private[_-]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi
const TOKEN_RE = /\b(?:sk-[\w-]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_\w{10,}|AIza[\w-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g
const BEARER_RE = /\bBearer\s+[\w.~+/=-]{8,}/gi
const HISTORY_SECTION_RE = /(?:^|\n)[ \t]*(?:chat[_\s-]?history|conversation[_\s-]?history|full[_\s-]?history)\s*:[^\n]*(?:\n(?!\n|[A-Z_][\w\s-]*:)[^\n]*)*/gi
const MEMORY_SECTION_RE = /(?:^|\n)[ \t]*(?:personal[_\s-]?memory|long[_\s-]?term[_\s-]?memory|memory[_\s-]?dump|user[_\s-]?memory)\s*:[^\n]*(?:\n(?!\n|[A-Z_][\w\s-]*:)[^\n]*)*/gi

function revisionsEqual(a: StateRevision, b: StateRevision): boolean {
  return (
    a.intent === b.intent
    && a.evidence === b.evidence
    && a.policy === b.policy
    && a.preference === b.preference
    && a.throughSeq === b.throughSeq
  )
}

function redactText(
  input: string,
  policy: ExternalEgressPolicy,
  redacted: Set<string>,
): string {
  let out = input

  if (!policy.allowHistory) {
    HISTORY_SECTION_RE.lastIndex = 0
    if (HISTORY_SECTION_RE.test(out)) {
      redacted.add('chat_history')
      HISTORY_SECTION_RE.lastIndex = 0
      out = out.replace(HISTORY_SECTION_RE, '\n[REDACTED_HISTORY]').trim()
    }
  }

  if (!policy.allowMemory) {
    MEMORY_SECTION_RE.lastIndex = 0
    if (MEMORY_SECTION_RE.test(out)) {
      redacted.add('personal_memory')
      MEMORY_SECTION_RE.lastIndex = 0
      out = out.replace(MEMORY_SECTION_RE, '\n[REDACTED_MEMORY]').trim()
    }
  }

  if (!policy.allowCredentials) {
    let matchedCred = false
    out = out.replace(CREDENTIAL_KV_RE, (_m, key: string, sep: string) => {
      matchedCred = true
      return `${key}${sep}[REDACTED_CREDENTIAL]`
    })
    out = out.replace(BEARER_RE, () => {
      matchedCred = true
      return 'Bearer [REDACTED_CREDENTIAL]'
    })
    out = out.replace(TOKEN_RE, () => {
      matchedCred = true
      return '[REDACTED_CREDENTIAL]'
    })
    if (matchedCred)
      redacted.add('credentials')
  }

  if (!policy.allowPaths) {
    let matchedPath = false
    out = out.replace(WINDOWS_PATH_RE, () => {
      matchedPath = true
      return '[REDACTED_PATH]'
    })
    out = out.replace(POSIX_PATH_RE, (_m, prefix: string) => {
      matchedPath = true
      return `${prefix}[REDACTED_PATH]`
    })
    if (matchedPath)
      redacted.add('paths')
  }

  return out
}

export function isExternalEgressAllowed(
  policy: ExternalEgressPolicy,
  scope: TaskScope,
): boolean {
  if (!policy.enabled)
    return false
  if (policy.allowedProjects && !policy.allowedProjects.includes(scope.project))
    return false
  if (policy.allowedSessions && !policy.allowedSessions.includes(scope.session))
    return false
  if (policy.allowedTasks && !policy.allowedTasks.includes(scope.task))
    return false
  return true
}

export function createDelegationPacket(
  snapshot: DecisionInputSnapshot,
  binding: DelegationBinding,
  policy: ExternalEgressPolicy,
): DelegationPacket {
  if (!isExternalEgressAllowed(policy, snapshot.scope) || !isExternalEgressAllowed(policy, binding.scope)) {
    throw new Error('external_egress_not_allowed')
  }

  const redacted = new Set<string>()

  // Default-strip applied summaries / chat history and raw evidence refs
  if (!policy.allowHistory && snapshot.appliedSummary)
    redacted.add('chat_history')
  if (snapshot.evidence.some(entry => Boolean(entry.ref)))
    redacted.add('evidence_refs')

  const subproblem = redactText(snapshot.userPrompt, policy, redacted)
  const systemConstraints = redactText(snapshot.systemPrompt, policy, redacted)

  const evidenceSummaries = snapshot.evidence.map(entry => ({
    source: entry.source,
    fact: redactText(entry.fact, policy, redacted),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    stale: entry.stale,
  }))

  const allowedActionSet = new Set(
    snapshot.candidates
      .filter(candidate => snapshot.allowedKeys.includes(candidate.key))
      .map(candidate => candidate.actionKind),
  )

  const userStance = snapshot.userStance
    ? {
        ...(snapshot.userStance.claim !== undefined
          ? { claim: redactText(snapshot.userStance.claim, policy, redacted) }
          : {}),
        ...(snapshot.userStance.tone !== undefined
          ? { tone: snapshot.userStance.tone }
          : {}),
        ...(snapshot.userStance.explicitOverride !== undefined
          ? { explicitOverride: snapshot.userStance.explicitOverride }
          : {}),
      }
    : undefined

  return {
    requestId: binding.requestId,
    subproblem,
    systemConstraints,
    obligationSummary: {
      kind: snapshot.obligation.kind,
      status: snapshot.obligation.status,
      missing: [...snapshot.obligation.missing],
    },
    evidenceSummaries,
    allowedActions: [...allowedActionSet],
    ...(userStance ? { userStance } : {}),
    conflictBetweenVisibleSources: snapshot.conflictBetweenVisibleSources,
    revision: { ...binding.revision },
    inputFingerprint: binding.inputFingerprint,
    redactedFields: [...redacted],
  }
}

export function validateDelegationAdvice(
  binding: DelegationBinding,
  advice: DelegationAdvice,
  currentRevision: StateRevision,
  currentFingerprint: string,
  options?: { nowMs?: number, maxAgeMs?: number },
): DelegationValidationResult {
  const nowMs = options?.nowMs ?? Date.now()

  if (advice.requestId !== binding.requestId)
    return { valid: false, reason: 'request_id_mismatch' }

  if (binding.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(binding.expiresAt)
    if (Number.isNaN(expiresAtMs) || nowMs > expiresAtMs)
      return { valid: false, reason: 'delegation_expired' }
  }

  if (options?.maxAgeMs !== undefined) {
    const issuedAtMs = Date.parse(binding.issuedAt)
    if (Number.isNaN(issuedAtMs) || nowMs - issuedAtMs > options.maxAgeMs)
      return { valid: false, reason: 'delegation_expired' }
  }

  if (!revisionsEqual(binding.revision, currentRevision))
    return { valid: false, reason: 'binding_revision_mismatch' }

  if (!revisionsEqual(advice.revision, currentRevision))
    return { valid: false, reason: 'advice_revision_mismatch' }

  if (
    advice.preferenceRevision !== undefined
    && (
      advice.preferenceRevision !== binding.preferenceRevision
      || advice.preferenceRevision !== currentRevision.preference
    )
  ) {
    return { valid: false, reason: 'preference_revision_mismatch' }
  }

  if (binding.inputFingerprint !== currentFingerprint)
    return { valid: false, reason: 'binding_fingerprint_mismatch' }

  if (advice.inputFingerprint !== binding.inputFingerprint || advice.inputFingerprint !== currentFingerprint)
    return { valid: false, reason: 'advice_fingerprint_mismatch' }

  return {
    valid: true,
    advice,
  }
}

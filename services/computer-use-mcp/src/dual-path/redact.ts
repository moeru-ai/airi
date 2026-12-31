export interface RedactionResult<T = string> {
  value: T
  redactedCount: number
}

const REDACTED = '[REDACTED]'
const REDACTED_PEM = '[REDACTED_PRIVATE_KEY]'

const ALREADY_REDACTED_RE = /^["']?\[REDACTED(?:_\w+)?\]["']?$/i
const ALREADY_REDACTED_SCHEME_RE = /^(?:Bearer|Basic)\s+\[REDACTED(?:_\w+)?\]$/i

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const SENSITIVE_KEY_ALT = [
  'x-api-key',
  'api[_-]?key',
  'access[_-]?token',
  'refresh[_-]?token',
  'auth[_-]?token',
  'id[_-]?token',
  'client[_-]?secret',
  'private[_-]?key',
  'set[_-]?cookie',
  'authorization',
  'password',
  'passwd',
  'token',
  'secret',
  'cookie',
].join('|')

// Matches sensitive key-value pairs in headers, env/config lines, query strings, and JSON.
const SENSITIVE_KV_RE = new RegExp(
  `((?:^|[^a-z0-9])["']?(?:${SENSITIVE_KEY_ALT})["']?\\s*[:=]\\s*)((?:Bearer|Basic)\\s+(?:\\[REDACTED(?:_\\w+)?\\]|[\\w.~+/=-]+)|"[^"]*"|'[^']*'|\\[REDACTED(?:_\\w+)?\\]|[^\\s,;&}\\]]+)`,
  'gi',
)

// Special handling for unquoted Cookie / Set-Cookie header lines containing semicolon-separated pairs.
const COOKIE_HEADER_RE = /((?:^|[\r\n])[ \t]*(?:set[_-]?cookie|cookie)[ \t]*:[ \t]*)([^"'\s][^"'\r\n]*)/gi

const AUTH_SCHEME_RE = /(?<![a-z0-9])(Bearer|Basic)\s+([\w.~+/=-]{8,})/gi

const SECRET_TOKEN_RE = /\b(?:sk-[\w-]{10,}|gh[pousr]_\w{10,}|github_pat_\w{10,}|hf_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g

const SENSITIVE_OBJECT_KEY_RE = new RegExp(`^(?:${SENSITIVE_KEY_ALT})$`, 'i')

function isAlreadyRedacted(rawValue: string): boolean {
  const trimmed = rawValue.trim()
  return ALREADY_REDACTED_RE.test(trimmed) || ALREADY_REDACTED_SCHEME_RE.test(trimmed)
}

function isEmptyQuotedOrBlank(rawValue: string): boolean {
  const trimmed = rawValue.trim()
  return trimmed.length === 0 || trimmed === '""' || trimmed === '\'\''
}

function formatRedactedKvValue(rawValue: string): string {
  const schemeMatch = /^(Bearer|Basic)\s+/i.exec(rawValue)
  if (schemeMatch) {
    return `${schemeMatch[1]} ${REDACTED}`
  }
  if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
    return `"${REDACTED}"`
  }
  if (rawValue.startsWith('\'') && rawValue.endsWith('\'') && rawValue.length >= 2) {
    return `'${REDACTED}'`
  }
  return REDACTED
}

/**
 * Deterministically redacts secrets (API keys, tokens, Bearer/Basic auth headers,
 * sensitive key-value pairs, cookies, and PEM private keys) from text.
 * Idempotent: running it again on already-redacted output yields redactedCount = 0.
 */
export function redactText(input: string): { value: string, redactedCount: number } {
  if (!input) {
    return { value: input, redactedCount: 0 }
  }

  let out = input
  let redactedCount = 0

  out = out.replace(PEM_PRIVATE_KEY_RE, () => {
    redactedCount += 1
    return REDACTED_PEM
  })

  out = out.replace(COOKIE_HEADER_RE, (full, prefix: string, rawVal: string) => {
    if (isEmptyQuotedOrBlank(rawVal) || isAlreadyRedacted(rawVal)) {
      return full
    }
    redactedCount += 1
    return `${prefix}${REDACTED}`
  })

  out = out.replace(SENSITIVE_KV_RE, (full, prefix: string, rawVal: string) => {
    if (isEmptyQuotedOrBlank(rawVal) || isAlreadyRedacted(rawVal)) {
      return full
    }
    redactedCount += 1
    return `${prefix}${formatRedactedKvValue(rawVal)}`
  })

  out = out.replace(AUTH_SCHEME_RE, (full, scheme: string, token: string) => {
    if (token.startsWith('[REDACTED')) {
      return full
    }
    redactedCount += 1
    return `${scheme} ${REDACTED}`
  })

  out = out.replace(SECRET_TOKEN_RE, () => {
    redactedCount += 1
    return REDACTED
  })

  return { value: out, redactedCount }
}

/**
 * Deterministically redacts secrets across nested JSON-like values without mutating the input.
 * Sensitive object keys with non-empty string values are replaced with `[REDACTED]`.
 */
export function redactValue(input: unknown): { value: unknown, redactedCount: number } {
  const seen = new WeakSet<object>()
  let redactedCount = 0

  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const result = redactText(node)
      redactedCount += result.redactedCount
      return result.value
    }

    if (node === null || node === undefined || typeof node !== 'object') {
      return node
    }

    if (node instanceof Date) {
      return new Date(node.getTime())
    }

    if (seen.has(node)) {
      return '[CIRCULAR]'
    }
    seen.add(node)

    if (Array.isArray(node)) {
      return node.map(item => visit(item))
    }

    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (SENSITIVE_OBJECT_KEY_RE.test(key) && typeof val === 'string') {
        if (val.length === 0 || isAlreadyRedacted(val)) {
          out[key] = val
        }
        else {
          redactedCount += 1
          out[key] = formatRedactedKvValue(val)
        }
      }
      else {
        out[key] = visit(val)
      }
    }
    return out
  }

  return { value: visit(input), redactedCount }
}

import type { Logger } from '@guiiai/logg'

import type { AuthDatabase } from './db'
import type { AuthMetrics } from './otel'

import { useLogger } from '@guiiai/logg'
import { emailDomainRule } from '@proj-airi/auth-shared'
import { APIError } from 'better-auth'
import { isDisposableEmailDomain } from 'disposable-email-domains-js'

export const EMAIL_DOMAIN_NOT_SUPPORTED_CODE = 'EMAIL_DOMAIN_NOT_SUPPORTED'
export const EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE = 'This email address is not supported for registration. Please use a standard email address.'

export const DEFAULT_EMAIL_DOMAIN_CACHE_TTL_MS = 60_000
const DEFAULT_ERROR_BACKOFF_MS = 10_000

/**
 * Domains issued by first-party OAuth/OpenID integrations or internal placeholders
 * that must never be blocked during account creation.
 */
const SYSTEM_ALLOWED_EMAIL_DOMAINS = new Set([
  'apple.placeholder.local',
  'privaterelay.appleid.com',
  'steam.placeholder.local',
  'users.noreply.github.com',
])

export type RegistrationEmailFlow = 'magic_link' | 'user_create'

export type EmailDomainDecision
  = | { allowed: true, domain: string | null, source: 'allowed' | 'no_domain' | 'override_allow' | 'system_domain' }
    | { allowed: false, domain: string, source: 'disposable_list' | 'override_block' }

export interface EmailDomainRuleSnapshot {
  allow: ReadonlySet<string>
  block: ReadonlySet<string>
}

export interface EmailDomainPolicy {
  evaluate: (email: string) => Promise<EmailDomainDecision>
  invalidateCache: () => void
}

export interface CreateEmailDomainPolicyOptions {
  db: Pick<AuthDatabase, 'select'>
  cacheTtlMs?: number
  errorBackoffMs?: number
  now?: () => number
  logger?: Logger
  isCommunityDisposable?: (domain: string) => boolean
}

/** Normalizes a raw domain string into lowercase ASCII form without trailing dots. */
export function normalizeEmailDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.+$/, '')
  if (!normalized || normalized.includes('@') || normalized.includes('..') || !normalized.includes('.'))
    return null
  return normalized
}

/** Extracts and normalizes the domain segment from an email address. */
export function extractEmailDomain(email: string): string | null {
  const trimmed = email.trim()
  const atIndex = trimmed.lastIndexOf('@')
  if (atIndex <= 0 || atIndex === trimmed.length - 1)
    return null
  return normalizeEmailDomain(trimmed.slice(atIndex + 1))
}

/**
 * Returns the domain and each parent domain with at least two labels
 * (for example `a.b.example.com` -> `['a.b.example.com', 'b.example.com', 'example.com']`).
 */
export function candidateDomainSuffixes(domain: string): string[] {
  const labels = domain.split('.')
  if (labels.length < 2)
    return []

  const candidates: string[] = []
  for (let i = 0; i <= labels.length - 2; i += 1) {
    candidates.push(labels.slice(i).join('.'))
  }
  return candidates
}

function emptySnapshot(): EmailDomainRuleSnapshot {
  return {
    allow: new Set<string>(),
    block: new Set<string>(),
  }
}

function matchesAnySuffix(suffixes: readonly string[], set: ReadonlySet<string>): boolean {
  for (const suffix of suffixes) {
    if (set.has(suffix))
      return true
  }
  return false
}

/**
 * Evaluates registration email domains in priority order:
 * 1. System-allowed placeholder/relay domains
 * 2. Database allowlist overrides (`action = 'allow'`)
 * 3. Database manual blocklist overrides (`action = 'block'`)
 * 4. Bundled community disposable-email domain list
 */
export function createEmailDomainPolicy(options: CreateEmailDomainPolicyOptions): EmailDomainPolicy {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_EMAIL_DOMAIN_CACHE_TTL_MS
  const errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS
  const now = options.now ?? Date.now
  const logger = options.logger ?? useLogger('email-domain-policy').useGlobalConfig()
  const isCommunityDisposable = options.isCommunityDisposable ?? isDisposableEmailDomain

  let cachedSnapshot: EmailDomainRuleSnapshot = emptySnapshot()
  let cacheExpiresAt = 0
  let inflightLoad: Promise<EmailDomainRuleSnapshot> | null = null

  async function loadOverrides(): Promise<EmailDomainRuleSnapshot> {
    const currentTime = now()
    if (currentTime < cacheExpiresAt)
      return cachedSnapshot

    if (inflightLoad)
      return inflightLoad

    inflightLoad = (async () => {
      try {
        const rows = await options.db
          .select({
            domain: emailDomainRule.domain,
            action: emailDomainRule.action,
          })
          .from(emailDomainRule)

        const allow = new Set<string>()
        const block = new Set<string>()
        for (const row of rows) {
          const domain = normalizeEmailDomain(row.domain)
          if (!domain)
            continue
          if (row.action === 'allow')
            allow.add(domain)
          else if (row.action === 'block')
            block.add(domain)
        }

        cachedSnapshot = { allow, block }
        cacheExpiresAt = now() + cacheTtlMs
        return cachedSnapshot
      }
      catch (error) {
        // NOTICE:
        // Degrade gracefully when email_domain_rules has not been migrated yet
        // during a rolling deploy or when the override query briefly fails.
        // Keeping the last-known-good override snapshot (or empty overrides)
        // preserves community disposable-domain blocking without breaking all signups.
        // Removal condition: never — auth registration must stay resilient to override-table read failures.
        logger.withError(error).warn('Failed to load email domain override rules; falling back to cached overrides and community blocklist')
        cacheExpiresAt = now() + errorBackoffMs
        return cachedSnapshot
      }
      finally {
        inflightLoad = null
      }
    })()

    return inflightLoad
  }

  return {
    async evaluate(email: string): Promise<EmailDomainDecision> {
      const domain = extractEmailDomain(email)
      if (!domain)
        return { allowed: true, domain: null, source: 'no_domain' }

      if (SYSTEM_ALLOWED_EMAIL_DOMAINS.has(domain))
        return { allowed: true, domain, source: 'system_domain' }

      const suffixes = candidateDomainSuffixes(domain)
      const overrides = await loadOverrides()

      if (matchesAnySuffix(suffixes, overrides.allow))
        return { allowed: true, domain, source: 'override_allow' }

      if (matchesAnySuffix(suffixes, overrides.block))
        return { allowed: false, domain, source: 'override_block' }

      if (isCommunityDisposable(domain))
        return { allowed: false, domain, source: 'disposable_list' }

      return { allowed: true, domain, source: 'allowed' }
    },
    invalidateCache() {
      cacheExpiresAt = 0
    },
  }
}

/** Rejects disallowed registration emails with a neutral user-facing error and domain-level metric. */
export async function assertRegistrationEmailAllowed(
  policy: EmailDomainPolicy,
  email: string,
  options: {
    flow: RegistrationEmailFlow
    metrics?: AuthMetrics | null
    logger?: Logger
  },
): Promise<void> {
  const decision = await policy.evaluate(email)
  if (decision.allowed)
    return

  options.metrics?.registrationEmailBlocked.add(1, {
    domain: decision.domain,
    source: decision.source,
    flow: options.flow,
  })
  const logger = options.logger ?? useLogger('email-domain-policy').useGlobalConfig()
  logger.withFields({
    domain: decision.domain,
    source: decision.source,
    flow: options.flow,
  }).warn('Blocked registration from disallowed email domain')

  // NOTICE:
  // Throw BAD_REQUEST (400) rather than FORBIDDEN (403).
  // Better Auth 1.7's /sign-up/email catches 403 APIError from user.create.before
  // when email verification is required and replaces it with a generic 200 response.
  // Source: node_modules/better-auth/dist/api/routes/sign-up.mjs L233.
  // Removal condition: never — 400 is also the accurate status for an unsupported email address.
  throw APIError.from('BAD_REQUEST', {
    code: EMAIL_DOMAIN_NOT_SUPPORTED_CODE,
    message: EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE,
  })
}

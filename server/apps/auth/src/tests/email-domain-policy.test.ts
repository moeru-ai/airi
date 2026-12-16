import type { AuthDatabase } from '../db'
import type { EmailService } from '../email'
import type { AuthEnv } from '../env'
import type { AuthMetrics } from '../otel'

import { emailDomainRule, user as userTable } from '@proj-airi/auth-shared'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { createAuth } from '../auth'
import {
  assertRegistrationEmailAllowed,
  candidateDomainSuffixes,
  createEmailDomainPolicy,
  EMAIL_DOMAIN_NOT_SUPPORTED_CODE,
  EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE,
  extractEmailDomain,
  normalizeEmailDomain,
} from '../email-domain-policy'
import { createTestDatabase } from './mock-db'

function createMockEmailService(): {
  service: EmailService
  sendVerification: ReturnType<typeof vi.fn>
  sendMagicLink: ReturnType<typeof vi.fn>
} {
  const sendVerification = vi.fn(async () => {})
  const sendMagicLink = vi.fn(async () => {})
  return {
    sendVerification,
    sendMagicLink,
    service: {
      send: vi.fn(async () => {}),
      sendVerification,
      sendPasswordReset: vi.fn(async () => {}),
      sendMagicLink,
      sendChangeEmailConfirmation: vi.fn(async () => {}),
      sendDeleteAccountVerification: vi.fn(async () => {}),
    },
  }
}

function createMockMetrics() {
  const registrationEmailBlocked = { add: vi.fn() }
  const metrics = {
    attempts: { add: vi.fn() },
    failures: { add: vi.fn() },
    userRegistered: { add: vi.fn() },
    userLogin: { add: vi.fn() },
    registrationEmailBlocked,
  } satisfies Record<keyof AuthMetrics, { add: ReturnType<typeof vi.fn> }>
  return { metrics: metrics as unknown as AuthMetrics, registrationEmailBlocked }
}

function createTestEnv(): AuthEnv {
  return {
    PUBLIC_URL: 'https://api.airi.test',
    BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
    ADDITIONAL_TRUSTED_ORIGINS: [],
  } as unknown as AuthEnv
}

function createMockRuleDb(loader: () => Promise<Array<{ domain: string, action: string }>>): Pick<AuthDatabase, 'select'> {
  const from = vi.fn(loader)
  const select = vi.fn(() => ({ from }))
  return { select } as unknown as Pick<AuthDatabase, 'select'>
}

describe('email domain policy helpers', () => {
  it('normalizes domains and extracts email domains safely', () => {
    expect(normalizeEmailDomain('  Example.COM. ')).toBe('example.com')
    expect(normalizeEmailDomain('localhost')).toBeNull()
    expect(normalizeEmailDomain('user@example.com')).toBeNull()
    expect(extractEmailDomain('User+tag@Sub.Example.COM.')).toBe('sub.example.com')
    expect(extractEmailDomain('invalid-email')).toBeNull()
    expect(candidateDomainSuffixes('a.b.example.com')).toEqual([
      'a.b.example.com',
      'b.example.com',
      'example.com',
    ])
  })

  it('evaluates allowlist -> manual blocklist -> community blocklist priority and caches overrides for 1 minute', async () => {
    let currentTime = 1_000_000
    let dbRows: Array<{ domain: string, action: string }> = [
      { domain: 'mailinator.com', action: 'allow' },
      { domain: 'blocked.example.com', action: 'block' },
      { domain: 'good.blocked.example.com', action: 'allow' },
    ]
    const loadRules = vi.fn(async () => dbRows)

    const policy = createEmailDomainPolicy({
      db: createMockRuleDb(loadRules),
      cacheTtlMs: 60_000,
      now: () => currentTime,
    })

    // Allow override beats bundled community disposable list (exact and subdomain).
    await expect(policy.evaluate('user@mailinator.com')).resolves.toEqual({
      allowed: true,
      domain: 'mailinator.com',
      source: 'override_allow',
    })
    await expect(policy.evaluate('user@sub.mailinator.com')).resolves.toEqual({
      allowed: true,
      domain: 'sub.mailinator.com',
      source: 'override_allow',
    })

    // Manual blocklist blocks exact and subdomain, while explicit allowlist on subdomain wins.
    await expect(policy.evaluate('user@blocked.example.com')).resolves.toEqual({
      allowed: false,
      domain: 'blocked.example.com',
      source: 'override_block',
    })
    await expect(policy.evaluate('user@sub.blocked.example.com')).resolves.toEqual({
      allowed: false,
      domain: 'sub.blocked.example.com',
      source: 'override_block',
    })
    await expect(policy.evaluate('user@good.blocked.example.com')).resolves.toEqual({
      allowed: true,
      domain: 'good.blocked.example.com',
      source: 'override_allow',
    })

    // Unlisted community disposable domain is blocked.
    await expect(policy.evaluate('user@guerrillamail.com')).resolves.toEqual({
      allowed: false,
      domain: 'guerrillamail.com',
      source: 'disposable_list',
    })

    // System placeholder and Apple private relay domains are always allowed without querying DB.
    await expect(policy.evaluate('123@privaterelay.appleid.com')).resolves.toEqual({
      allowed: true,
      domain: 'privaterelay.appleid.com',
      source: 'system_domain',
    })
    await expect(policy.evaluate('76561198000000000@steam.placeholder.local')).resolves.toEqual({
      allowed: true,
      domain: 'steam.placeholder.local',
      source: 'system_domain',
    })
    await expect(policy.evaluate('sub123@apple.placeholder.local')).resolves.toEqual({
      allowed: true,
      domain: 'apple.placeholder.local',
      source: 'system_domain',
    })
    await expect(policy.evaluate('123+octocat@users.noreply.github.com')).resolves.toEqual({
      allowed: true,
      domain: 'users.noreply.github.com',
      source: 'system_domain',
    })

    // Only one DB read occurred inside the 60s TTL window.
    expect(loadRules).toHaveBeenCalledTimes(1)

    // Remove the allow override and advance past 60s; mailinator.com is blocked again.
    dbRows = []
    currentTime += 60_001
    await expect(policy.evaluate('user@mailinator.com')).resolves.toEqual({
      allowed: false,
      domain: 'mailinator.com',
      source: 'disposable_list',
    })
    expect(loadRules).toHaveBeenCalledTimes(2)
  })

  it('falls back to the community blocklist when reading email_domain_rules fails', async () => {
    const policy = createEmailDomainPolicy({
      db: createMockRuleDb(async () => {
        throw new Error('relation "email_domain_rules" does not exist')
      }),
    })

    await expect(policy.evaluate('user@mailinator.com')).resolves.toEqual({
      allowed: false,
      domain: 'mailinator.com',
      source: 'disposable_list',
    })
    await expect(policy.evaluate('user@example.com')).resolves.toEqual({
      allowed: true,
      domain: 'example.com',
      source: 'allowed',
    })
  })

  it('records domain-level metrics without logging the full email address', async () => {
    const { metrics, registrationEmailBlocked } = createMockMetrics()
    const policy = createEmailDomainPolicy({
      db: createMockRuleDb(async () => []),
    })

    await expect(assertRegistrationEmailAllowed(policy, 'victim@mailinator.com', {
      flow: 'user_create',
      metrics,
    })).rejects.toMatchObject({
      body: {
        code: EMAIL_DOMAIN_NOT_SUPPORTED_CODE,
        message: EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE,
      },
    })

    expect(registrationEmailBlocked.add).toHaveBeenCalledWith(1, {
      domain: 'mailinator.com',
      source: 'disposable_list',
      flow: 'user_create',
    })
  })
})

describe('createAuth registration email blocking', () => {
  it('blocks disposable email sign-up without creating a user or sending verification mail', async () => {
    const db = await createTestDatabase()
    const { service, sendVerification } = createMockEmailService()
    const { metrics, registrationEmailBlocked } = createMockMetrics()
    const auth = createAuth(db as unknown as AuthDatabase, createTestEnv(), service, metrics)

    const response = await auth.handler(new Request('https://api.airi.test/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'burner@mailinator.com',
        password: 'StrongPassword123!',
        name: 'Burner',
      }),
    }))

    expect(response.status).toBe(400)
    const payload = await response.json() as { code?: string, message?: string }
    expect(payload.code).toBe(EMAIL_DOMAIN_NOT_SUPPORTED_CODE)
    expect(payload.message).toBe(EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE)
    expect(sendVerification).not.toHaveBeenCalled()
    expect(registrationEmailBlocked.add).toHaveBeenCalledWith(1, {
      domain: 'mailinator.com',
      source: 'disposable_list',
      flow: 'user_create',
    })

    const created = await db.select().from(userTable).where(eq(userTable.email, 'burner@mailinator.com'))
    expect(created).toHaveLength(0)
  })

  it('allows sign-up when a disposable domain is explicitly whitelisted in email_domain_rules', async () => {
    const db = await createTestDatabase()
    await db.insert(emailDomainRule).values({
      domain: 'mailinator.com',
      action: 'allow',
      note: 'Temporarily allowed for test',
      updatedBy: 'operator-1',
    })
    const { service, sendVerification } = createMockEmailService()
    const auth = createAuth(db as unknown as AuthDatabase, createTestEnv(), service)

    const response = await auth.handler(new Request('https://api.airi.test/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'allowed@mailinator.com',
        password: 'StrongPassword123!',
        name: 'Allowed',
      }),
    }))

    expect(response.status).toBe(200)
    expect(sendVerification).toHaveBeenCalledOnce()
  })

  it('blocks new disposable email magic-link requests before sending mail, while allowing existing accounts', async () => {
    const db = await createTestDatabase()
    await db.insert(userTable).values({
      id: 'legacy-disposable-user',
      name: 'Legacy User',
      email: 'legacy@mailinator.com',
      emailVerified: true,
    })

    const { service, sendMagicLink } = createMockEmailService()
    const { metrics, registrationEmailBlocked } = createMockMetrics()
    const auth = createAuth(db as unknown as AuthDatabase, createTestEnv(), service, metrics)

    // New disposable email is blocked before sending mail.
    const blockedResp = await auth.handler(new Request('https://api.airi.test/api/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'new-burner@mailinator.com',
        callbackURL: '/',
      }),
    }))

    expect(blockedResp.status).toBe(400)
    const blockedPayload = await blockedResp.json() as { code?: string, message?: string }
    expect(blockedPayload.code).toBe(EMAIL_DOMAIN_NOT_SUPPORTED_CODE)
    expect(blockedPayload.message).toBe(EMAIL_DOMAIN_NOT_SUPPORTED_MESSAGE)
    expect(sendMagicLink).not.toHaveBeenCalled()
    expect(registrationEmailBlocked.add).toHaveBeenCalledWith(1, {
      domain: 'mailinator.com',
      source: 'disposable_list',
      flow: 'magic_link',
    })

    // Existing legacy account with a disposable email still receives its magic link.
    const allowedResp = await auth.handler(new Request('https://api.airi.test/api/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'legacy@mailinator.com',
        callbackURL: '/',
      }),
    }))

    expect(allowedResp.status).toBe(200)
    expect(sendMagicLink).toHaveBeenCalledOnce()
    expect(sendMagicLink.mock.calls[0][0].to).toBe('legacy@mailinator.com')
  })
})

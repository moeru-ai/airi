import { describe, expect, it } from 'vitest'

import { redactText, redactValue } from './redact'

describe('redactText', () => {
  it('returns empty or clean text unchanged with zero count', () => {
    expect(redactText('')).toEqual({ value: '', redactedCount: 0 })
    const clean = 'Saved draft.txt at version 3 after readback verified.'
    expect(redactText(clean)).toEqual({ value: clean, redactedCount: 0 })
  })

  it('redacts known token prefixes (sk-, gh[pousr]_, hf_, AKIA, github_pat_)', () => {
    const tokens = [
      ['sk', 'proj', '1234567890abcdefghij'].join('-'),
      ['sk', 'ant', 'api03', 'abcdef1234567890'].join('-'),
      ['ghp', '1234567890abcdef123456'].join('_'),
      ['gho', '1234567890abcdef123456'].join('_'),
      ['ghu', '1234567890abcdef123456'].join('_'),
      ['ghs', '1234567890abcdef123456'].join('_'),
      ['ghr', '1234567890abcdef123456'].join('_'),
      'hf_1234567890abcdef123456',
      'AKIAIOSFODNN7EXAMPLE',
      'github_pat_11ABCDEFG_1234567890',
    ]

    for (const token of tokens) {
      const result = redactText(`leaked=${token} done`)
      expect(result.value).toBe('leaked=[REDACTED] done')
      expect(result.redactedCount).toBe(1)
      expect(result.value).not.toContain(token)
    }
  })

  it('redacts standalone Bearer tokens and Authorization headers', () => {
    const standalone = redactText('Sent Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 to server')
    expect(standalone.value).toBe('Sent Bearer [REDACTED] to server')
    expect(standalone.redactedCount).toBe(1)

    const header = redactText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456\nHost: example.com')
    expect(header.value).toBe('Authorization: Bearer [REDACTED]\nHost: example.com')
    expect(header.redactedCount).toBe(1)
    expect(header.value).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('redacts sensitive KV pairs across env, query, JSON, and header formats', () => {
    const syntheticApiKey = ['sk', '1234567890abcdef'].join('-')
    const input = [
      'password=supersecret!',
      `OPENAI_API_KEY=${syntheticApiKey}`,
      '{"api_key": "abc-xyz-999", "token": "tok_secret_123", "secret": "s3cr3t", "ok": true}',
      'https://api.example.com/v1?token=querytok123&page=2',
      'Cookie: sid=abc123; csrf=xyz789',
      'Set-Cookie: auth=def456; HttpOnly; Secure',
      'authorization: Basic dXNlcjpwYXNz',
    ].join('\n')

    const result = redactText(input)
    expect(result.redactedCount).toBeGreaterThanOrEqual(8)
    for (const secret of [
      'supersecret!',
      syntheticApiKey,
      'abc-xyz-999',
      'tok_secret_123',
      's3cr3t',
      'querytok123',
      'abc123',
      'xyz789',
      'def456',
      'dXNlcjpwYXNz',
    ]) {
      expect(result.value).not.toContain(secret)
    }
    expect(result.value).toContain('"ok": true')
    expect(result.value).toContain('&page=2')
  })

  it('redacts PEM private keys across multiple lines', () => {
    const pem = [
      'prefix',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAv3exampleline1',
      'MIIEowIBAAKCAQEAv3exampleline2',
      '-----END RSA PRIVATE KEY-----',
      'suffix',
    ].join('\n')

    const result = redactText(pem)
    expect(result.value).toBe('prefix\n[REDACTED_PRIVATE_KEY]\nsuffix')
    expect(result.redactedCount).toBe(1)
  })

  it('is deterministic and idempotent', () => {
    const syntheticKey = ['sk', '1234567890abcdef'].join('-')
    const input = `api_key="${syntheticKey}" password=hunter2 Bearer abcdefgh12345\nCookie: sid=1; csrf=2`
    const first = redactText(input)
    const second = redactText(first.value)

    expect(first.redactedCount).toBe(4)
    expect(second.value).toBe(first.value)
    expect(second.redactedCount).toBe(0)
  })
})

describe('redactValue', () => {
  it('recursively redacts nested JSON objects and arrays without mutating input', () => {
    const original = {
      status: 'ok',
      count: 3,
      flag: false,
      empty: null,
      api_key: 'top-secret-key',
      nested: {
        password: 'pw-value',
        token: '',
        note: 'used gh' + 'p_1234567890abcdef123456',
        items: [
          { cookie: 'sid=xyz; theme=dark' },
          'plain text',
          'hf_1234567890abcdef1234',
        ],
      },
    }
    const snapshot = structuredClone(original)

    const result = redactValue(original)
    expect(original).toEqual(snapshot)
    expect(result.redactedCount).toBe(5)
    expect(result.value).toEqual({
      status: 'ok',
      count: 3,
      flag: false,
      empty: null,
      api_key: '[REDACTED]',
      nested: {
        password: '[REDACTED]',
        token: '',
        note: 'used [REDACTED]',
        items: [
          { cookie: '[REDACTED]' },
          'plain text',
          '[REDACTED]',
        ],
      },
    })
  })

  it('handles circular references and Date objects safely', () => {
    const date = new Date('2026-12-25T00:00:00.000Z')
    const obj: Record<string, unknown> = {
      createdAt: date,
      secret: 'my-secret',
    }
    obj.self = obj

    const result = redactValue(obj)
    const value = result.value as Record<string, unknown>
    expect(result.redactedCount).toBe(1)
    expect(value.secret).toBe('[REDACTED]')
    expect(value.self).toBe('[CIRCULAR]')
    expect(value.createdAt).toBeInstanceOf(Date)
    expect((value.createdAt as Date).toISOString()).toBe('2026-12-25T00:00:00.000Z')
  })

  it('is idempotent on already redacted objects', () => {
    const first = redactValue({
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456',
      msg: 'key AKIAIOSFODNN7EXAMPLE',
    })
    const second = redactValue(first.value)
    expect(second.value).toEqual(first.value)
    expect(second.redactedCount).toBe(0)
  })
})

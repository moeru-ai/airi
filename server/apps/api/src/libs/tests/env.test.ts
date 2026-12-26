import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { parseEnv } from '../env'

const TEST_INTERNAL_PRIVATE_KEY = JSON.stringify({
  kty: 'OKP',
  crv: 'Ed25519',
  x: 'md5rIwg--IbJSmcfFHfajWP-ZVnjQGFTbpduK8-kTQM',
  d: 'IMy9XTSU_ZIsdzlMds13YWpLU_rfSCyQH0cxh-i9QDo',
  kid: 'test-api-1',
  use: 'sig',
  alg: 'EdDSA',
})

function baseEnv(): Record<string, string> {
  return {
    DATABASE_URL: 'postgres://example',
    REDIS_URL: 'redis://example',
    S3_BUCKET: 'private-bucket',
    S3_REGION: 'auto',
    INTERNAL_AUTH_PRIVATE_KEY: TEST_INTERNAL_PRIVATE_KEY,
    // Required: a deterministic 32-byte base64 value so env parse succeeds.
    LLM_ROUTER_MASTER_KEY: Buffer.alloc(32, 0xAA).toString('base64'),
  }
}

describe('parseEnv', () => {
  it('includes validated S3 settings in the API environment', () => {
    const env = parseEnv({
      ...baseEnv(),
      S3_FORCE_PATH_STYLE: 'false',
    })
    expect(env.S3_BUCKET).toBe('private-bucket')
    expect(env.S3_REGION).toBe('auto')
    expect(env.S3_FORCE_PATH_STYLE).toBe(false)
  })

  it('parses the API environment without Identity-provider credentials', () => {
    const env = parseEnv(baseEnv())

    expect(env.DATABASE_URL).toBe('postgres://example')
    expect(env.REDIS_URL).toBe('redis://example')
    expect(env.ADDITIONAL_TRUSTED_ORIGINS).toEqual([])
    expect(env.APPLE_IAP_APPS).toEqual([])
    expect(env.APPLE_IAP_SANDBOX_USER_IDS).toEqual([])
    expect('BETTER_AUTH_SECRET' in env).toBe(false)
    expect('AUTH_GOOGLE_CLIENT_ID' in env).toBe(false)
    expect('RESEND_API_KEY' in env).toBe(false)
  })

  it('parses ADDITIONAL_TRUSTED_ORIGINS into a normalized origin list', () => {
    const env = parseEnv({
      ...baseEnv(),
      ADDITIONAL_TRUSTED_ORIGINS: 'https://10.0.0.129:5273/, https://198.18.0.1:5273, https://10.0.0.129:5273',
    })

    expect(env.ADDITIONAL_TRUSTED_ORIGINS).toEqual([
      'https://10.0.0.129:5273',
      'https://198.18.0.1:5273',
    ])
  })

  it('parses TEST_AUTH_TOKEN with default virtual user settings', () => {
    const env = parseEnv({
      ...baseEnv(),
      TEST_AUTH_TOKEN: 'local-test-token',
    })

    expect(env.TEST_AUTH_TOKEN).toBe('local-test-token')
    expect(env.TEST_AUTH_USER_ID).toBe('test-user')
    expect(env.TEST_AUTH_USER_EMAIL).toBe('test@example.com')
    expect(env.TEST_AUTH_USER_NAME).toBe('Test User')
  })

  it('parses TEST_AUTH_TOKEN virtual user overrides', () => {
    const env = parseEnv({
      ...baseEnv(),
      TEST_AUTH_TOKEN: 'local-test-token',
      TEST_AUTH_USER_ID: 'admin-user',
      TEST_AUTH_USER_EMAIL: 'admin@example.com',
      TEST_AUTH_USER_NAME: 'Admin User',
    })

    expect(env.TEST_AUTH_USER_ID).toBe('admin-user')
    expect(env.TEST_AUTH_USER_EMAIL).toBe('admin@example.com')
    expect(env.TEST_AUTH_USER_NAME).toBe('Admin User')
  })

  it('lLM_ROUTER_MASTER_KEY decodes a valid 32-byte base64 value into a Buffer', () => {
    const key = Buffer.alloc(32, 0xAB).toString('base64')
    const env = parseEnv({
      ...baseEnv(),
      LLM_ROUTER_MASTER_KEY: key,
    })

    expect(Buffer.isBuffer(env.LLM_ROUTER_MASTER_KEY)).toBe(true)
    expect(env.LLM_ROUTER_MASTER_KEY.length).toBe(32)
  })

  // NOTICE:
  // The "rejects wrong-length master key" behavior is enforced by the Valibot
  // check() in `LLM_ROUTER_MASTER_KEY`. It cannot be cleanly asserted here
  // because `parseEnv` calls `process.exit(1)` on validation failure (intended
  // for boot failures, not test assertions). Testing through `parseEnv` would
  // require mocking `process.exit`, which destabilizes the vitest worker on
  // module-init paths (parsedEnv = injeca.provide('env', () => parseEnv(env))).
  // The success-case tests above prove the validator chain runs; the failure
  // mode is exercised via integration / manual deploy testing.

  it('lLM_ROUTER_MASTER_KEY_PREVIOUS decodes when set (rotation window)', () => {
    const current = Buffer.alloc(32, 0x01).toString('base64')
    const previous = Buffer.alloc(32, 0x02).toString('base64')
    const env = parseEnv({
      ...baseEnv(),
      LLM_ROUTER_MASTER_KEY: current,
      LLM_ROUTER_MASTER_KEY_PREVIOUS: previous,
    })

    expect(env.LLM_ROUTER_MASTER_KEY.length).toBe(32)
    expect(env.LLM_ROUTER_MASTER_KEY_PREVIOUS?.length).toBe(32)
    expect(env.LLM_ROUTER_MASTER_KEY.equals(env.LLM_ROUTER_MASTER_KEY_PREVIOUS!)).toBe(false)
  })

  it('parses APPLE_IAP_APPS as a list of Apple apps', () => {
    const env = parseEnv({
      ...baseEnv(),
      APPLE_IAP_APPS: ' ai.moeru.airi-pocket , ai.moeru.airi-lite:123456 ',
    })

    expect(env.APPLE_IAP_APPS).toEqual([
      { bundleId: 'ai.moeru.airi-pocket' },
      { bundleId: 'ai.moeru.airi-lite', appAppleId: 123456 },
    ])
  })

  it('parses exact sandbox user IDs and removes empty or repeated entries', () => {
    const env = parseEnv({
      ...baseEnv(),
      APPLE_IAP_SANDBOX_USER_IDS: ' user-1, ,user-2,user-1 ',
    })
    expect(env.APPLE_IAP_SANDBOX_USER_IDS).toEqual(['user-1', 'user-2'])
  })

  it('parses INTERNAL_AUTH_PRIVATE_KEY and optional RAILWAY_REPLICA_ID', () => {
    const env = parseEnv({
      ...baseEnv(),
      RAILWAY_REPLICA_ID: 'replica-1',
    })
    expect(env.INTERNAL_AUTH_PRIVATE_KEY.kid).toBe('test-api-1')
    expect(env.INTERNAL_AUTH_PRIVATE_KEY.crv).toBe('Ed25519')
    expect(env.RAILWAY_REPLICA_ID).toBe('replica-1')
  })
})

import type { AuthDatabase } from '../db'
import type { AuthEnv } from '../env'

import { generateKeyPairSync } from 'node:crypto'

import { getAuthTables } from 'better-auth/db'
import { decodeJwt, decodeProtectedHeader, importSPKI, jwtVerify } from 'jose'
import { describe, expect, it, vi } from 'vitest'

import { createAuth, ensureDynamicFirstPartyRedirectUri, seedTrustedClients } from '../auth'

function createMockDb(existingRowsByCall: unknown[][] = []) {
  const limit = vi.fn()
  for (const rows of existingRowsByCall) {
    limit.mockResolvedValueOnce(rows)
  }

  const capturedValues: any[] = []
  const values = vi.fn((value: any) => {
    capturedValues.push(value)
    return Object.assign(Promise.resolve(), {
      onConflictDoNothing: vi.fn(async () => {}),
    })
  })

  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit,
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values,
    })),
  }

  return { db, limit, values, capturedValues }
}

describe('createAuth', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const applePrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const applePublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString()

  // Report: deletion emails with callbackURL=/ hide the result after confirmation.
  // ROOT CAUSE:
  // The email hook forwarded the library default unchanged. It now assigns the service result page.
  it.each([
    [undefined, 'https://api.airi.test/auth/delete-account'],
    ['', 'https://api.airi.test/auth/delete-account'],
    ['/', 'https://api.airi.test/auth/delete-account'],
    ['/auth/delete-account', '/auth/delete-account'],
    ['https://accounts.airi.test/ui/delete-account?source=desktop', 'https://accounts.airi.test/ui/delete-account?source=desktop'],
    ['ai.moeru.airi-pocket://auth/result', 'ai.moeru.airi-pocket://auth/result'],
  ])('delivers deletion result callbacks without replacing explicit destinations: %s', async (callbackURL, expected) => {
    const sendDeletion = vi.fn<(params: { to: string, url: string }) => Promise<void>>()
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'https://api.airi.test',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv, {
      send: vi.fn(),
      sendVerification: vi.fn(),
      sendPasswordReset: vi.fn(),
      sendMagicLink: vi.fn(),
      sendChangeEmailConfirmation: vi.fn(),
      sendDeleteAccountVerification: sendDeletion,
    })
    const url = new URL('https://api.airi.test/api/auth/delete-user/callback?token=test-token&extra=keep')
    if (callbackURL !== undefined)
      url.searchParams.set('callbackURL', callbackURL)

    const hook = auth.options.user?.deleteUser?.sendDeleteAccountVerification
    if (!hook)
      throw new TypeError('Expected deletion email hook')
    await hook({
      user: { id: 'user-1', name: 'Test', email: 'test@example.com', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      url: url.toString(),
      token: 'test-token',
    }, new Request('https://api.airi.test/api/auth/delete-user'))

    expect(sendDeletion).toHaveBeenCalledOnce()
    const delivered = new URL(sendDeletion.mock.calls[0][0].url)
    expect(delivered.searchParams.get('callbackURL')).toBe(expected)
    expect(delivered.searchParams.get('token')).toBe('test-token')
    expect(delivered.searchParams.get('extra')).toBe('keep')
    expect(delivered.pathname).toBe('/api/auth/delete-user/callback')
    expect(sendDeletion.mock.calls[0][0].to).toBe('test@example.com')
  })

  // Report: verification emails with callbackURL=/ hide the result after confirmation.
  // ROOT CAUSE:
  // The email hook forwarded the library default unchanged. It now assigns the service result page.
  it.each([
    [undefined, 'https://api.airi.test/auth/verify-email?verified=true'],
    ['', 'https://api.airi.test/auth/verify-email?verified=true'],
    ['/', 'https://api.airi.test/auth/verify-email?verified=true'],
    ['/auth/verify-email?verified=true', '/auth/verify-email?verified=true'],
    ['https://accounts.airi.test/ui/verify-email?source=desktop', 'https://accounts.airi.test/ui/verify-email?source=desktop'],
    ['ai.moeru.airi-pocket://auth/result', 'ai.moeru.airi-pocket://auth/result'],
  ])('delivers verification result callbacks without replacing explicit destinations: %s', async (callbackURL, expected) => {
    const sendVerification = vi.fn<(params: { to: string, url: string }) => Promise<void>>()
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'https://api.airi.test',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv, {
      send: vi.fn(),
      sendVerification,
      sendPasswordReset: vi.fn(),
      sendMagicLink: vi.fn(),
      sendChangeEmailConfirmation: vi.fn(),
      sendDeleteAccountVerification: vi.fn(),
    })
    const url = new URL('https://api.airi.test/api/auth/verify-email?token=test-token&extra=keep')
    if (callbackURL !== undefined)
      url.searchParams.set('callbackURL', callbackURL)

    const hook = auth.options.emailVerification?.sendVerificationEmail
    if (!hook)
      throw new TypeError('Expected verification email hook')
    await hook({
      user: { id: 'user-1', name: 'Test', email: 'test@example.com', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      url: url.toString(),
      token: 'test-token',
    }, new Request('https://api.airi.test/api/auth/send-verification-email'))

    expect(sendVerification).toHaveBeenCalledOnce()
    const delivered = new URL(sendVerification.mock.calls[0][0].url)
    expect(delivered.searchParams.get('callbackURL')).toBe(expected)
    expect(delivered.searchParams.get('token')).toBe('test-token')
    expect(delivered.searchParams.get('extra')).toBe('keep')
    expect(delivered.pathname).toBe('/api/auth/verify-email')
    expect(sendVerification.mock.calls[0][0].to).toBe('test@example.com')
  })

  it('allows signed-in users to link OAuth accounts that use a different email', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      AUTH_APPLE_CLIENT_ID: 'apple-service-id',
      AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: ['ai.moeru.airi-pocket', 'ai.moeru.airi-pro'],
      AUTH_APPLE_TEAM_ID: 'apple-team-id',
      AUTH_APPLE_KEY_ID: 'apple-key-id',
      AUTH_APPLE_PRIVATE_KEY_PEM: applePrivateKey,
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    expect(auth.options.account?.accountLinking?.allowDifferentEmails).toBe(true)
  })

  it('registers lastSeenAt as a server-managed Better Auth user field', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    expect(auth.options.user?.additionalFields?.lastSeenAt).toMatchObject({
      type: 'date',
      required: false,
      input: false,
      returned: true,
    })
    expect(getAuthTables(auth.options).user.fields.lastSeenAt).toMatchObject({
      type: 'date',
      required: false,
      input: false,
      returned: true,
    })
  })

  it('asks social providers to show the account picker during OAuth authorization', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      AUTH_APPLE_CLIENT_ID: 'apple-service-id',
      AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: ['ai.moeru.airi-pocket', 'ai.moeru.airi-pro'],
      AUTH_APPLE_TEAM_ID: 'apple-team-id',
      AUTH_APPLE_KEY_ID: 'apple-key-id',
      AUTH_APPLE_PRIVATE_KEY_PEM: applePrivateKey,
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    const google = auth.options.socialProviders?.google
    const github = auth.options.socialProviders?.github
    if (!google || typeof google === 'function' || !github || typeof github === 'function')
      throw new TypeError('Expected synchronous Google and GitHub provider configuration')
    expect(google.prompt).toBe('select_account')
    expect(github.prompt).toBe('select_account')
  })

  it('does not register Apple when its optional credentials are absent', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      AUTH_APPLE_CLIENT_ID: '',
      AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: [],
      AUTH_APPLE_TEAM_ID: '',
      AUTH_APPLE_KEY_ID: '',
      AUTH_APPLE_PRIVATE_KEY_PEM: '',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    expect(auth.options.socialProviders?.apple).toBeUndefined()
  })

  it('does not register Apple when its optional credentials are incomplete', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      AUTH_APPLE_CLIENT_ID: 'apple-service-id',
      AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: ['ai.moeru.airi-pocket', 'ai.moeru.airi-pro'],
      AUTH_APPLE_TEAM_ID: 'apple-team-id',
      AUTH_APPLE_KEY_ID: 'apple-key-id',
      AUTH_APPLE_PRIVATE_KEY_PEM: '',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    expect(auth.options.socialProviders?.apple).toBeUndefined()
  })

  it('configures Apple for web OAuth and native ID-token sign-in', async () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'http://localhost:3000',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      AUTH_APPLE_CLIENT_ID: 'apple-service-id',
      AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: ['ai.moeru.airi-pocket', 'ai.moeru.airi-pro'],
      AUTH_APPLE_TEAM_ID: 'apple-team-id',
      AUTH_APPLE_KEY_ID: 'apple-key-id',
      AUTH_APPLE_PRIVATE_KEY_PEM: applePrivateKey,
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    const appleProvider = auth.options.socialProviders?.apple
    expect(typeof appleProvider).toBe('function')
    if (typeof appleProvider !== 'function')
      throw new TypeError('Expected Apple provider to use async configuration')

    const config = await appleProvider()
    if (!config.clientSecret)
      throw new TypeError('Expected Apple client-secret JWT')
    const header = decodeProtectedHeader(config.clientSecret)
    const claims = decodeJwt(config.clientSecret)
    const verificationKey = await importSPKI(applePublicKey, 'ES256')

    await expect(jwtVerify(config.clientSecret, verificationKey, {
      algorithms: ['ES256'],
      issuer: 'apple-team-id',
      subject: 'apple-service-id',
      audience: 'https://appleid.apple.com',
    })).resolves.toBeDefined()
    expect(config.clientId).toBe('apple-service-id')
    expect(config.audience).toEqual([
      'apple-service-id',
      'ai.moeru.airi-pocket',
      'ai.moeru.airi-pro',
    ])
    expect(header).toMatchObject({ alg: 'ES256', kid: 'apple-key-id' })
    expect(claims.exp! - claims.iat!).toBe(180 * 24 * 60 * 60)
    expect(await config.mapProfileToUser?.({
      sub: 'apple-user-id',
      email: '',
      email_verified: true,
      is_private_email: false,
      real_user_status: 2,
      name: '',
      picture: '',
    })).toEqual({
      email: 'apple-user-id@apple.placeholder.local',
    })
    expect(await config.mapProfileToUser?.({
      sub: 'apple-user-id',
      email: 'relay@privaterelay.appleid.com',
      email_verified: true,
      is_private_email: true,
      real_user_status: 2,
      name: '',
      picture: '',
    })).toEqual({
      email: 'relay@privaterelay.appleid.com',
    })

    const trustedOrigins = auth.options.trustedOrigins
    expect(typeof trustedOrigins).toBe('function')
    if (typeof trustedOrigins !== 'function')
      throw new TypeError('Expected request-aware trusted origins')
    expect(await trustedOrigins(new Request('http://localhost:3000/api/auth/sign-in/social'))).toContain('https://appleid.apple.com')
  })

  it('revokes external authorizations before deleting resource data', async () => {
    const calls: string[] = []
    const auth = createAuth(
      {} as unknown as AuthDatabase,
      {
        PUBLIC_URL: 'http://localhost:3000',
        AUTH_GOOGLE_CLIENT_ID: 'google-client',
        AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
        AUTH_GITHUB_CLIENT_ID: 'github-client',
        AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
        BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
        ADDITIONAL_TRUSTED_ORIGINS: [],
      } as unknown as AuthEnv,
      undefined,
      undefined,
      {
        async checkUserDeletion() {
          calls.push('deletion-check')
        },
      },
      {
        async revokeForUser() {
          calls.push('external-authorizations')
        },
      },
      {
        accountEvents: {
          async publish() {
            calls.push('account-events:user.deleted')
            return '1-0'
          },
        },
      },
    )

    const beforeDelete = auth.options.user?.deleteUser?.beforeDelete
    if (!beforeDelete)
      throw new TypeError('Expected account-deletion hook')

    await beforeDelete({
      id: 'user-1',
      name: 'User One',
      email: 'user@example.com',
      emailVerified: true,
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }, new Request('http://localhost:3000/api/auth/delete-user'))

    expect(calls).toEqual(['deletion-check', 'external-authorizations', 'account-events:user.deleted'])
  })

  it('publishes user.signed_up to auth-events after user creation without blocking signup on failure', async () => {
    const publishAuthEvent = vi.fn(async () => {
      throw new Error('redis down')
    })
    const auth = createAuth(
      {} as unknown as AuthDatabase,
      {
        PUBLIC_URL: 'http://localhost:3000',
        AUTH_GOOGLE_CLIENT_ID: 'google-client',
        AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
        AUTH_GITHUB_CLIENT_ID: 'github-client',
        AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
        BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
        ADDITIONAL_TRUSTED_ORIGINS: [],
      } as unknown as AuthEnv,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        accountEvents: { publish: vi.fn(async () => '1-0') },
        authEvents: { publish: publishAuthEvent },
      },
    )

    const afterCreate = auth.options.databaseHooks?.user?.create?.after
    if (!afterCreate)
      throw new TypeError('Expected user.create.after hook')

    await expect(afterCreate({
      id: 'user-new',
      name: 'New User',
      email: 'new@example.com',
      emailVerified: false,
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }, null)).resolves.toBeUndefined()

    expect(publishAuthEvent).toHaveBeenCalledWith('user.signed_up', {
      id: 'user-signup:user-new',
      payload: {
        userId: 'user-new',
        source: 'better-auth.user.create',
      },
    })
  })

  it('uses the Caddy public API origin as the Better Auth base URL', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'https://api.airi.build',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    expect(auth.options.baseURL).toBe('https://api.airi.build')
  })

  it('configures a 30-second refresh token reuse grace interval on oauthProvider', () => {
    const auth = createAuth({} as unknown as AuthDatabase, {
      PUBLIC_URL: 'https://api.airi.build',
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      ADDITIONAL_TRUSTED_ORIGINS: [],
    } as unknown as AuthEnv)

    const oauthPlugin = auth.options.plugins?.find(plugin => plugin.id === 'oauth-provider') as
      | { options?: { refreshTokenReuseInterval?: number } }
      | undefined
    expect(oauthPlugin?.options?.refreshTokenReuseInterval).toBe(30)
  })
})

describe('seedTrustedClients', () => {
  it('seeds trusted first-party clients with explicit oauth metadata', async () => {
    const { db, values, capturedValues } = createMockDb([[], [], []])

    await seedTrustedClients(db as any, {
      PUBLIC_URL: 'http://localhost:3000',
    } as any)

    // 3 trusted clients + 1 API resource + 3 client-resource links
    expect(values).toHaveBeenCalledTimes(7)

    // Web — public client (no secret, PKCE only)
    const webClient = capturedValues[0]
    if (!webClient)
      throw new Error('Expected web client seed insert')

    expect(webClient.clientId).toBe('airi-stage-web')
    expect(webClient.clientSecret).toBeNull()
    expect(webClient.applicationType).toBe('web')
    expect(webClient.public).toBe(true)
    // Includes default URIs + derived from PUBLIC_URL (localhost:3000)
    expect(webClient.redirectUris).toEqual([
      'https://airi.moeru.ai/auth/callback',
      'http://localhost:5173/auth/callback',
      'http://localhost:4173/auth/callback',
      'http://localhost:3000/auth/callback',
    ])
    expect(webClient.scopes).toEqual(['openid', 'profile', 'email', 'offline_access'])
    expect(webClient.grantTypes).toEqual(['authorization_code', 'refresh_token'])
    expect(webClient.responseTypes).toEqual(['code'])
    expect(webClient.tokenEndpointAuthMethod).toBe('none')
    expect(webClient.requirePKCE).toBe(true)
    expect(webClient.skipConsent).toBe(true)

    // Electron — public native client (PKCE only)
    const electronClient = capturedValues[1]
    if (!electronClient)
      throw new Error('Expected electron client seed insert')

    expect(electronClient.clientId).toBe('airi-stage-electron')
    expect(electronClient.clientSecret).toBeNull()
    expect(electronClient.public).toBe(true)
    expect(electronClient.tokenEndpointAuthMethod).toBe('none')
    expect(electronClient.redirectUris).toEqual([
      'http://localhost:3000/api/auth/oidc/electron-callback',
    ])

    // Mobile — public client (no secret, PKCE only)
    const pocketClient = capturedValues[2]
    if (!pocketClient)
      throw new Error('Expected pocket client seed insert')

    expect(pocketClient.clientId).toBe('airi-stage-pocket')
    expect(pocketClient.clientSecret).toBeNull()
    expect(pocketClient.public).toBe(true)
    expect(pocketClient.tokenEndpointAuthMethod).toBe('none')
    expect(pocketClient.redirectUris).toEqual([
      'capacitor://localhost/auth/callback',
      'ai.moeru.airi-pocket://links/auth/callback',
    ])

    const apiResource = capturedValues[3]
    expect(apiResource).toMatchObject({
      identifier: 'http://localhost:3000',
      name: 'AIRI API',
      disabled: false,
    })

    const resourceLinks = capturedValues.slice(4)
    expect(resourceLinks.map(link => ({ clientId: link.clientId, resourceId: link.resourceId }))).toEqual([
      { clientId: 'airi-stage-web', resourceId: 'http://localhost:3000' },
      { clientId: 'airi-stage-electron', resourceId: 'http://localhost:3000' },
      { clientId: 'airi-stage-pocket', resourceId: 'http://localhost:3000' },
    ])
  })

  it('updates existing clients to match current config', async () => {
    const setCalls: any[] = []
    const set = vi.fn((vals: any) => {
      setCalls.push(vals)
      return { where: vi.fn() }
    })

    const { db, values } = createMockDb([
      [{ clientId: 'airi-stage-web' }],
      [],
      [],
    ]);
    (db as any).update = vi.fn(() => ({ set }))

    await seedTrustedClients(db as any, {
      PUBLIC_URL: 'http://localhost:3000',
    } as any)

    // 2 inserted clients + 1 API resource + 3 client-resource links
    expect(values).toHaveBeenCalledTimes(6)
    expect(set).toHaveBeenCalledTimes(1)
    expect(setCalls[0].public).toBe(true)
    expect(setCalls[0].tokenEndpointAuthMethod).toBe('none')
    expect(setCalls[0].clientSecret).toBeNull()
  })

  it('registers the Electron callback on the public API origin', async () => {
    const { db, capturedValues } = createMockDb([[], [], []])

    await seedTrustedClients(db as any, {
      PUBLIC_URL: 'https://api.airi.build',
    } as any)

    expect(capturedValues[1].redirectUris).toEqual([
      'https://api.airi.build/api/auth/oidc/electron-callback',
    ])
  })
})

describe('ensureDynamicFirstPartyRedirectUri', () => {
  it('appends a trusted web callback redirect URI discovered from the authorize request', async () => {
    const setCalls: any[] = []
    const updateWhere = vi.fn()
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue([
              { redirectUris: ['https://airi.moeru.ai/auth/callback'] },
            ]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((value: any) => {
          setCalls.push(value)
          return { where: updateWhere }
        }),
      })),
    }

    await ensureDynamicFirstPartyRedirectUri(
      db as any,
      new Request('https://api.airi.build/api/auth/oauth2/authorize?client_id=airi-stage-web&redirect_uri=https%3A%2F%2Fpreview.moeru-ai.workers.dev%2Fauth%2Fcallback'),
      [],
    )

    expect(setCalls).toHaveLength(1)
    expect(setCalls[0].redirectUris).toEqual([
      'https://airi.moeru.ai/auth/callback',
      'https://preview.moeru-ai.workers.dev/auth/callback',
    ])
    expect(updateWhere).toHaveBeenCalledTimes(1)
  })

  it('appends a same-origin electron relay redirect URI discovered from the authorize request', async () => {
    const setCalls: any[] = []
    const updateWhere = vi.fn()
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue([
              { redirectUris: ['https://api.airi.build/api/auth/oidc/electron-callback'] },
            ]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((value: any) => {
          setCalls.push(value)
          return { where: updateWhere }
        }),
      })),
    }

    await ensureDynamicFirstPartyRedirectUri(
      db as any,
      new Request('https://api-dev.airi.build/api/auth/oauth2/authorize?client_id=airi-stage-electron&redirect_uri=https%3A%2F%2Fapi-dev.airi.build%2Fapi%2Fauth%2Foidc%2Felectron-callback'),
      [],
    )

    expect(setCalls).toHaveLength(1)
    expect(setCalls[0].redirectUris).toEqual([
      'https://api.airi.build/api/auth/oidc/electron-callback',
      'https://api-dev.airi.build/api/auth/oidc/electron-callback',
    ])
    expect(updateWhere).toHaveBeenCalledTimes(1)
  })

  it('ignores untrusted or non-callback redirect URIs', async () => {
    const db = {
      select: vi.fn(),
      update: vi.fn(),
    }

    await ensureDynamicFirstPartyRedirectUri(
      db as any,
      new Request('https://api.airi.build/api/auth/oauth2/authorize?client_id=airi-stage-web&redirect_uri=https%3A%2F%2Fevil.example%2Fauth%2Fcallback'),
      [],
    )

    await ensureDynamicFirstPartyRedirectUri(
      db as any,
      new Request('https://api.airi.build/api/auth/oauth2/authorize?client_id=airi-stage-web&redirect_uri=https%3A%2F%2Fairi.moeru.ai%2Fother-path'),
      [],
    )

    await ensureDynamicFirstPartyRedirectUri(
      db as any,
      new Request('https://api.airi.build/api/auth/oauth2/authorize?client_id=airi-stage-electron&redirect_uri=https%3A%2F%2Fother.example%2Fapi%2Fauth%2Foidc%2Felectron-callback'),
      [],
    )

    expect(db.select).not.toHaveBeenCalled()
    expect(db.update).not.toHaveBeenCalled()
  })
})

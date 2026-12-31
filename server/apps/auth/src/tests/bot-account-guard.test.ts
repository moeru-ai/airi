import type { BetterAuthOptions } from 'better-auth'

import { describe, expect, it, vi } from 'vitest'

import { botAccountGuard } from '../plugins/bot-account-guard'

type SessionCreateHook = NonNullable<NonNullable<NonNullable<BetterAuthOptions['databaseHooks']>['session']>['create']>['before']
type BotSessionCreateHook = NonNullable<SessionCreateHook>
type BotSession = Parameters<BotSessionCreateHook>[0]
type BotContext = Parameters<BotSessionCreateHook>[1]

async function getSessionCreateHook(): Promise<BotSessionCreateHook> {
  const initialized = await botAccountGuard().init?.({} as never)
  const before = initialized?.options?.databaseHooks?.session?.create?.before
  if (!before)
    throw new TypeError('Expected botAccountGuard to register a session-create hook')
  return before
}

function createContext(user: { accountType?: string | null } | null) {
  return {
    context: {
      internalAdapter: {
        findUserById: vi.fn(async () => user),
      },
    },
  } as unknown as BotContext
}

function createSession(userId: string): BotSession {
  const now = new Date()
  return {
    id: 'session-1',
    token: 'session-token',
    userId,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  }
}

describe('botAccountGuard', () => {
  it('declares accountType and metadata as hidden server-managed fields', () => {
    expect(botAccountGuard().schema).toMatchObject({
      user: {
        fields: {
          accountType: {
            type: 'string',
            defaultValue: 'user',
            required: true,
            input: false,
            returned: false,
            index: true,
          },
          metadata: {
            type: 'json',
            required: false,
            input: false,
            returned: false,
          },
        },
      },
    })
  })

  it('allows session creation for regular accounts', async () => {
    const before = await getSessionCreateHook()
    const context = createContext({ accountType: 'user' })

    await expect(before(createSession('user-1'), context)).resolves.toBeUndefined()
  })

  it('rejects session creation for bot accounts', async () => {
    const before = await getSessionCreateHook()
    const context = createContext({ accountType: 'bot' })

    await expect(before(createSession('bot-1'), context)).rejects.toMatchObject({
      body: {
        code: 'BOT_ACCOUNT_SIGN_IN_DISABLED',
      },
    })
  })

  it.each([null, {}, { accountType: 'unknown' }])('fails closed when adapter user classification is invalid: %j', async (rawUser) => {
    const before = await getSessionCreateHook()
    const context = createContext(rawUser as { accountType?: string | null } | null)

    await expect(before(createSession('user-invalid'), context)).rejects.toMatchObject({
      body: {
        code: 'INVALID_ACCOUNT_TYPE',
      },
    })
  })
})

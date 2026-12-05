import type { BetterAuthPlugin } from 'better-auth'

import { isBotAccount, USER_ACCOUNT_TYPES } from '@proj-airi/auth-shared'
import { APIError } from 'better-auth'
import { object, picklist, safeParse } from 'valibot'

const BotAccountStateSchema = object({
  accountType: picklist(USER_ACCOUNT_TYPES),
})

/**
 * Keeps management-owned account classification and metadata in the generated
 * Better Auth schema and blocks end-user session creation for bot accounts.
 *
 * Both fields set `input: false` and `returned: false` so end-user clients can
 * neither write nor read internal account classification or metadata.
 */
export function botAccountGuard(): BetterAuthPlugin {
  return {
    id: 'bot-account-guard',
    schema: {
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
    },
    init() {
      return {
        options: {
          databaseHooks: {
            session: {
              create: {
                async before(session, context) {
                  if (!context)
                    return

                  const rawUser = await context.context.internalAdapter.findUserById(session.userId)
                  const parsed = safeParse(BotAccountStateSchema, rawUser)
                  if (!parsed.success) {
                    throw APIError.from('FORBIDDEN', {
                      code: 'INVALID_ACCOUNT_TYPE',
                      message: 'Sign-in is not allowed for this account',
                    })
                  }
                  if (!isBotAccount(parsed.output))
                    return

                  throw APIError.from('FORBIDDEN', {
                    code: 'BOT_ACCOUNT_SIGN_IN_DISABLED',
                    message: 'Sign-in is not allowed for this account',
                  })
                },
              },
            },
          },
        },
      }
    },
  }
}

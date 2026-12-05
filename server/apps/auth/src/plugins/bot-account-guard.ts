import type { BetterAuthPlugin } from 'better-auth'

import { isBotAccount } from '@proj-airi/auth-shared'
import { APIError } from 'better-auth'

interface BotAccountState {
  accountType?: string | null
}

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

                  const user = await context.context.internalAdapter.findUserById(session.userId) as BotAccountState | null
                  if (!isBotAccount(user ?? {}))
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

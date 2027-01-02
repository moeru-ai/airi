import type { BetterAuthPlugin } from 'better-auth'

import type { AuthDatabase } from '../db'

import { randomUUID } from 'node:crypto'

import { userUsernameHistory } from '@proj-airi/auth-shared'
import { APIError } from 'better-auth'
import { createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { addDays, isAfter } from 'date-fns'
import { and, eq, gt } from 'drizzle-orm'
import { boolean, object, optional, safeParse, string } from 'valibot'

/** The shortest handle. */
export const USERNAME_MIN_LENGTH = 3
/** The longest handle. */
export const USERNAME_MAX_LENGTH = 20

/**
 * Lower-case letters, digits, and single underscores. A handle starts and ends with a letter or a digit.
 * The plugin lower-cases a handle before this check, so `Name` and `name` are one handle.
 */
const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9]|_(?!_))*[a-z0-9]$/

/**
 * Words that nobody can use as a handle, or as one part of a handle between underscores.
 * They name the team, the staff roles, or paths of the AIRI sites, so a handle cannot look official or shadow a page.
 */
export const RESERVED_USERNAME_WORDS: ReadonlySet<string> = new Set([
  // The team and the product.
  'airi',
  'moeru',
  'moeruai',
  'projairi',
  'official',
  'team',
  // Staff roles.
  'admin',
  'administrator',
  'root',
  'system',
  'staff',
  'support',
  'help',
  'moderator',
  'mod',
  'operator',
  'security',
  // Paths of the market and the account pages.
  'api',
  'auth',
  'oauth',
  'login',
  'logout',
  'signin',
  'signup',
  'register',
  'me',
  'mine',
  'my',
  'items',
  'item',
  'users',
  'user',
  'search',
  'settings',
  'account',
  'new',
  'edit',
  'about',
  'terms',
  'privacy',
  'market',
  'store',
  'www',
  // Values that read as missing.
  'null',
  'undefined',
  'anonymous',
  'unknown',
  'deleted',
])

/** Lower-cases a handle. The username plugin stores the result and compares handles with it. */
export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase()
}

/**
 * Checks a normalized handle against the character set and the reserved words.
 * The username plugin checks the length before this function.
 */
export function isUsernameAllowed(username: string): boolean {
  if (!USERNAME_PATTERN.test(username))
    return false
  return !username.split('_').some(part => RESERVED_USERNAME_WORDS.has(part))
}

export interface UsernamePolicyOptions {
  /** Days between two changes of a handle. The first handle has no wait. */
  changeIntervalDays: number
  /** Days that a handle stays with its user after the user changes it. Nobody can take it in that time. */
  holdDays: number
  /** The clock. Tests pass a fixed one. */
  now?: () => Date
}

const UpdateUserBodySchema = object({ username: optional(string()) })
const IsUsernameAvailableBodySchema = object({ username: string() })
const AvailabilitySchema = object({ available: boolean() })

const USERNAME_CHANGE_TOO_SOON = {
  code: 'USERNAME_CHANGE_TOO_SOON',
  message: 'You changed your username recently. Try again later.',
}

const USERNAME_IS_ALREADY_TAKEN = {
  code: 'USERNAME_IS_ALREADY_TAKEN',
  message: 'Username is already taken. Please try another.',
}

const USERNAME_REQUIRED = {
  code: 'USERNAME_REQUIRED',
  message: 'A username cannot be removed. Choose another one instead.',
}

/**
 * Adds the AIRI rules to the username plugin of Better Auth: how often a user can change the handle, and how long an
 * old handle stays with its user. Each change writes the old handle to `user_username_history`, so an old address can
 * redirect to the new handle.
 *
 * Put this plugin after `username()`. Better Auth runs the database hooks of the plugins in their order, so the
 * username plugin checks the value first.
 */
export function usernamePolicy(db: AuthDatabase, options: UsernamePolicyOptions): BetterAuthPlugin {
  const now = options.now ?? (() => new Date())

  /** The user who holds a handle that somebody gave up, while nobody else can take it. */
  async function findHolder(username: string, at: Date): Promise<string | null> {
    const [row] = await db
      .select({ userId: userUsernameHistory.userId })
      .from(userUsernameHistory)
      .where(and(eq(userUsernameHistory.username, username), gt(userUsernameHistory.heldUntil, at)))
      .limit(1)
    return row?.userId ?? null
  }

  return {
    id: 'username-policy',
    schema: {
      user: {
        fields: {
          usernameUpdatedAt: {
            type: 'date',
            required: false,
            input: false,
            returned: true,
          },
        },
      },
      userUsernameHistory: {
        fields: {
          username: {
            type: 'string',
            required: true,
            unique: true,
          },
          userId: {
            type: 'string',
            required: true,
            references: { model: 'user', field: 'id', onDelete: 'cascade' },
            index: true,
          },
          heldUntil: {
            type: 'date',
            required: true,
          },
          createdAt: {
            type: 'date',
            required: true,
          },
        },
      },
    },
    hooks: {
      // An after hook, because Better Auth applies the session of a Bearer token only after every before hook ran.
      after: [
        {
          // A handle that another user gave up is not free while it is held.
          matcher: context => context.path === '/is-username-available',
          handler: createAuthMiddleware(async (ctx) => {
            const answer = safeParse(AvailabilitySchema, ctx.context.returned)
            const body = safeParse(IsUsernameAvailableBodySchema, ctx.body)
            if (!answer.success || !answer.output.available || !body.success)
              return
            const holder = await findHolder(normalizeUsername(body.output.username), now())
            if (!holder)
              return
            const session = await getSessionFromCtx(ctx)
            if (session?.user.id === holder)
              return
            return ctx.json({ available: false })
          }),
        },
      ],
    },
    init() {
      return {
        options: {
          databaseHooks: {
            user: {
              create: {
                // A new account can send a handle on sign-up. A held handle is not free for it either.
                async before(data) {
                  const body = safeParse(UpdateUserBodySchema, data)
                  if (!body.success || !body.output.username)
                    return
                  if (await findHolder(normalizeUsername(body.output.username), now()))
                    throw APIError.from('BAD_REQUEST', USERNAME_IS_ALREADY_TAKEN)
                },
              },
              update: {
                async before(data, context) {
                  if (context?.path !== '/update-user' || !('username' in data))
                    return

                  const body = safeParse(UpdateUserBodySchema, data)
                  if (!body.success || body.output.username === undefined)
                    throw APIError.from('BAD_REQUEST', USERNAME_REQUIRED)

                  const userId = context.context.session?.user.id
                  if (!userId)
                    return

                  const current = await context.context.internalAdapter.findUserById(userId) as { username?: string | null, usernameUpdatedAt?: Date | string | null } | null
                  const next = normalizeUsername(body.output.username)
                  const previous = current?.username ?? null
                  if (previous === next)
                    return

                  const at = now()
                  if (previous && current?.usernameUpdatedAt) {
                    const allowedAt = addDays(new Date(current.usernameUpdatedAt), options.changeIntervalDays)
                    if (isAfter(allowedAt, at))
                      throw APIError.from('BAD_REQUEST', USERNAME_CHANGE_TOO_SOON)
                  }

                  const holder = await findHolder(next, at)
                  if (holder && holder !== userId)
                    throw APIError.from('BAD_REQUEST', USERNAME_IS_ALREADY_TAKEN)

                  // The user takes back an old handle, so it is no longer in the history.
                  if (holder === userId) {
                    await db.delete(userUsernameHistory)
                      .where(and(eq(userUsernameHistory.username, next), eq(userUsernameHistory.userId, userId)))
                  }

                  if (previous) {
                    const heldUntil = addDays(at, options.holdDays)
                    await db.insert(userUsernameHistory)
                      .values({ id: randomUUID(), username: previous, userId, heldUntil, createdAt: at })
                      .onConflictDoUpdate({
                        target: userUsernameHistory.username,
                        set: { userId, heldUntil, createdAt: at },
                      })
                  }

                  return { data: { ...data, usernameUpdatedAt: at } }
                },
              },
            },
          },
        },
      }
    },
  }
}

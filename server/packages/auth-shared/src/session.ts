export const USER_ACCOUNT_TYPES = ['user', 'bot'] as const
export type UserAccountType = (typeof USER_ACCOUNT_TYPES)[number]

/**
 * Reserved internal email domain for management-created bot accounts.
 * Auth blocks outbound mail to this domain so placeholder addresses never reach Resend.
 */
export const BOT_EMAIL_DOMAIN = 'bot.airi.internal'

/** Authenticated principal exposed to AIRI resource handlers. */
export interface AuthSession {
  user: {
    id: string
    name: string
    email: string
    emailVerified: boolean
    image?: string | null
    banned?: boolean | null
    banReason?: string | null
    banExpires?: Date | null
    lastSeenAt?: Date | null
    createdAt: Date
    updatedAt: Date
  }
  session: {
    id: string
    token: string
    userId: string
    expiresAt: Date
    createdAt: Date
    updatedAt: Date
    ipAddress?: string | null
    userAgent?: string | null
  }
}

/**
 * Evaluates Better Auth's persisted ban fields without requiring its runtime.
 * Expired temporary bans are treated as inactive on stateless JWT paths.
 */
export function isUserBannedNow(user: { banned?: boolean | null, banExpires?: Date | string | null }): boolean {
  if (!user.banned)
    return false
  if (user.banExpires == null)
    return true
  return new Date(user.banExpires).getTime() > Date.now()
}

/** Reports whether a user row is classified as an internal bot account. */
export function isBotAccount(user: { accountType?: string | null }): boolean {
  return user.accountType === 'bot'
}

/** Reports whether an email uses the reserved internal bot domain. */
export function isBotEmailAddress(email: string): boolean {
  const normalized = email.trim().toLowerCase()
  const atIndex = normalized.lastIndexOf('@')
  if (atIndex <= 0)
    return false
  const domain = normalized.slice(atIndex + 1)
  return domain === BOT_EMAIL_DOMAIN || domain.endsWith(`.${BOT_EMAIL_DOMAIN}`)
}

/**
 * Projects a database user row to the public AuthSession user shape so internal
 * fields such as `accountType` and `metadata` never leak to end-user clients.
 */
export function toPublicAuthUser(row: AuthSession['user']): AuthSession['user'] {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    ...(row.image !== undefined ? { image: row.image } : {}),
    ...(row.banned !== undefined ? { banned: row.banned } : {}),
    ...(row.banReason !== undefined ? { banReason: row.banReason } : {}),
    ...(row.banExpires !== undefined ? { banExpires: row.banExpires } : {}),
    ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

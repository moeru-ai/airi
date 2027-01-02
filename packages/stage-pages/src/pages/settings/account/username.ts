import { nullable, object, optional, safeParse, string } from 'valibot'

const UserWithUsernameSchema = object({ username: optional(nullable(string())) })

/** The handle of a session user, or null before the user sets one. */
export function readUsername(user: unknown): string | null {
  const parsed = safeParse(UserWithUsernameSchema, user)
  return parsed.success ? parsed.output.username ?? null : null
}

/** The longest handle that the Auth service accepts. The service checks every other rule. */
const SUGGESTION_MAX_LENGTH = 20

/**
 * A first handle to offer a user without one: the part of the email address before `@`, or the display name, in
 * lower-case letters, digits, and single underscores. The user still saves it, and the Auth service checks it.
 * Returns an empty string when neither gives at least three characters.
 */
export function suggestUsername(source: { email?: string | null, name?: string | null }): string {
  for (const candidate of [source.email?.split('@')[0], source.name]) {
    const handle = (candidate ?? '')
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, SUGGESTION_MAX_LENGTH)
      .replace(/_+$/, '')
    if (handle.length >= 3)
      return handle
  }
  return ''
}

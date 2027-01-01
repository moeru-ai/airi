/** The id of an account file has at most this many characters. */
export const ACCOUNT_FILE_ID_MAX_LENGTH = 128

/** Local ids of chat backgrounds start with this text. The device lists its backgrounds by it. */
export const BACKGROUND_LOCAL_ID_PREFIX = 'bg-'

function base64UrlEncode(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/**
 * A local id as an id of an account route, which takes `[\w-]` only. Base64url keeps any id, also `user:<id>`, and
 * every device derives the same account id from the same local id.
 *
 * Use when:
 * - A device names a local file or document in the account.
 * - The server adds a row that a device must find under a local id, for example a background from the market.
 *
 * @returns `undefined` when the encoded id is longer than `maxLength`.
 */
export function encodeAccountId(localId: string, maxLength: number): string | undefined {
  const id = base64UrlEncode(new TextEncoder().encode(localId))
  return id.length > 0 && id.length <= maxLength ? id : undefined
}

/** The local id of an account id, or `undefined` when no local id encodes to it. Account ids come from the network. */
export function decodeAccountId(accountId: string): string | undefined {
  try {
    const base64 = accountId.replaceAll('-', '+').replaceAll('_', '/')
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), char => char.charCodeAt(0))
    const localId = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return localId && base64UrlEncode(new TextEncoder().encode(localId)) === accountId ? localId : undefined
  }
  catch {
    return undefined
  }
}

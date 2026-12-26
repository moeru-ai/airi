import { base64UrlEncode } from '@proj-airi/stage-shared/auth'

/**
 * A local id as an id of an account route, which takes `[\w-]` only. Base64url keeps any id, also `user:<id>`, and
 * every device derives the same account id from the same local id.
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

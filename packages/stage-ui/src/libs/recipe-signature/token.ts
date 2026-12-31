import type { RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRelease, RecipeTokenType } from '@proj-airi/server-sdk-shared'

import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { RecipeReleaseSchema, recipeSigningAlgorithm, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

/** The public keys that this client trusts: the raw key as base64url text, by the id of the key. */
export type TrustedKeys = ReadonlyMap<string, string>

/**
 * What the signatures of a token prove.
 *
 * - `valid`: one signature of a trusted key holds.
 * - `invalid`: a signature names a trusted key and does not hold. Someone made or changed the token.
 * - `untrusted`: no signature names a trusted key, so this client cannot tell.
 */
export type TokenProof = 'valid' | 'invalid' | 'untrusted'

const headerSchema = v.pipe(v.string(), v.parseJson(), v.object({ alg: v.string(), kid: v.string(), typ: v.string() }))

function bytesOf(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

/** The text of a base64url part of a token, or `undefined` for other text. A token comes from a file. */
function textOf(base64url: string): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytesOf(base64url))
  }
  catch {
    return undefined
  }
}

/** The protected headers of a token. A header that this client cannot read names no key. */
export function headersOf(token: RecipeToken) {
  return token.signatures.flatMap((signature) => {
    const header = v.safeParse(headerSchema, textOf(signature.protected))
    return header.success ? [{ ...signature, header: header.output }] : []
  })
}

/** The payload of a token as `schema` reads it, or `undefined`. It says nothing about the signatures. */
export function payloadOf<Schema extends v.GenericSchema>(token: RecipeToken, schema: Schema): v.InferOutput<Schema> | undefined {
  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), schema), textOf(token.payload))
  return parsed.success ? parsed.output as v.InferOutput<Schema> : undefined
}

/**
 * The release that a token names, before anyone verified it. `newer` means that the token has a form that only a later
 * version of the app reads: another type, or a content hash of a later rule. `undefined` means that it is no release.
 */
export function releaseOf(token: RecipeToken): RecipeRelease | 'newer' | undefined {
  const types = headersOf(token).map(({ header }) => header.typ)
  if (types.length > 0 && !types.includes(recipeTokenTypes.release))
    return 'newer'
  const release = payloadOf(token, RecipeReleaseSchema)
  return release && !release.content.startsWith('1:') ? 'newer' : release
}

/** Verifies a token of the type `type` with the keys that this client trusts. One valid signature is enough. */
export function proofOf(token: RecipeToken, type: RecipeTokenType, trusted: TrustedKeys): TokenProof {
  let named = false
  for (const { header, protected: head, signature } of headersOf(token)) {
    const key = trusted.get(header.kid)
    if (key === undefined || header.typ !== type || header.alg !== recipeSigningAlgorithm)
      continue
    named = true
    try {
      if (ml_dsa87.verify(bytesOf(signature), new TextEncoder().encode(`${head}.${token.payload}`), bytesOf(key)))
        return 'valid'
    }
    catch {
      // A signature or a key of a wrong length holds as little as a wrong one.
    }
  }
  return named ? 'invalid' : 'untrusted'
}

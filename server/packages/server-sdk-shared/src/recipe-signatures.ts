import * as v from 'valibot'

/** The algorithm of the signatures, by its JOSE name (RFC 9964). ML-DSA-87 is the post-quantum signature of CNSA 2.0. */
export const recipeSigningAlgorithm = 'ML-DSA-87'

/**
 * The `typ` header of each signature, by what the token says. A reader takes only the type that it asks for, so a token
 * never passes as one of another kind.
 *
 * A reader ignores a field that it does not know. A change that an old reader must not miss takes a new type.
 */
export const recipeTokenTypes = {
  release: 'airi-recipe+jws',
  revocations: 'airi-recipe-revocations+jws',
  key: 'airi-recipe-key+jws',
  keyRevocation: 'airi-recipe-key-revocation+jws',
} as const

export type RecipeTokenType = typeof recipeTokenTypes[keyof typeof recipeTokenTypes]

/**
 * A signed statement of AIRI Cloud: a JWS in the general JSON form, with one payload and one signature for each key that
 * signed. While a key gets replaced, the old and the new key both sign. One valid signature of a trusted key is enough.
 *
 * A recipe file carries the token of its release as it is.
 */
export const RecipeTokenSchema = v.object({
  payload: v.pipe(v.string(), v.minLength(1)),
  signatures: v.pipe(v.array(v.object({ protected: v.string(), signature: v.string() })), v.minLength(1)),
})

export type RecipeToken = v.InferOutput<typeof RecipeTokenSchema>

/** The form of each id that Cloud makes: a recipe, an author, or a key. */
export const RecipeIdSchema = v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/))

/**
 * The hash of what a recipe does: the version of the rule, the hash function, and the digest. The ADR of the recipe
 * signatures defines version 1, which has a SHA-512 digest.
 *
 * A token can hold a hash of a later rule. A client then says that the file needs a newer app. So the schema takes each
 * form of a later version.
 */
export const RecipeContentHashSchema = v.pipe(v.string(), v.regex(/^(?:1:sha512:[\da-f]{128}|(?!1:)\d+:[a-z\d]+:[\da-f]+)$/))

/** A copyright notice, for example `© 2026 Example`. */
export const RecipeCopyrightSchema = v.object({
  /** The year in which Cloud signed the first version of the recipe. */
  year: v.pipe(v.number(), v.integer()),
  /** It stays when the author takes another nickname. */
  holder: v.string(),
})

export const RecipeAuthorSchema = v.object({
  /** A public id of the account. It is not the user id, and it stays when the author takes another nickname. */
  id: RecipeIdSchema,
  /** The nickname at the time of the signature. Cloud answers with the current one. */
  name: v.string(),
})

/** One version of a recipe, as another release names it. */
export const RecipeSourceSchema = v.object({
  recipeId: RecipeIdSchema,
  /** Counts the releases of the recipe, from 1. Cloud assigns it. */
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /**
   * Cloud gets only the hash of the content, so it cannot compare the name. A client that has the content refuses a token
   * with another name than the recipe has.
   */
  name: v.string(),
  content: RecipeContentHashSchema,
  author: RecipeAuthorSchema,
  /** An SPDX license expression, for example `CC-BY-4.0`. */
  license: v.string(),
  /** Absent for a release without a notice, for example under `CC0-1.0`. */
  copyright: v.optional(RecipeCopyrightSchema),
})

export type RecipeSource = v.InferOutput<typeof RecipeSourceSchema>

/** The payload of a `release` token. It never changes. A change of the keys signs the same text again. */
export const RecipeReleaseSchema = v.object({
  ...RecipeSourceSchema.entries,
  /**
   * The origin whose accounts the signature vouches for. A client decides by the key. It reads the issuer only to name the
   * server of a token without a trusted key.
   */
  issuer: v.string(),
  issuedAt: v.pipe(v.string(), v.isoTimestamp()),
  /** The content of the version before this one. */
  previous: v.optional(RecipeContentHashSchema),
  /**
   * The recipes that this one comes from, the direct one first and the origin last. Cloud reads them from the token of the
   * direct one.
   */
  sources: v.optional(v.pipe(v.array(RecipeSourceSchema), v.minLength(1))),
})

export type RecipeRelease = v.InferOutput<typeof RecipeReleaseSchema>

/** The payload of a `key` token. The keys before a new key sign it, so a client that trusts one of them trusts the new one. */
export const RecipeKeyEndorsementSchema = v.object({
  issuer: v.string(),
  /** The public key as a JWK of RFC 9964. */
  key: v.object({ kty: v.literal('AKP'), alg: v.string(), pub: v.string(), kid: RecipeIdSchema }),
  issuedAt: v.pipe(v.string(), v.isoTimestamp()),
})

export type RecipeKeyEndorsement = v.InferOutput<typeof RecipeKeyEndorsementSchema>

/**
 * The payload of a `keyRevocation` token. The key signs it itself, so a client that trusts only this key accepts it, and
 * the thief of one key cannot revoke another one.
 */
export const RecipeKeyRevocationSchema = v.object({
  issuer: v.string(),
  kid: RecipeIdSchema,
})

export type RecipeKeyRevocation = v.InferOutput<typeof RecipeKeyRevocationSchema>

/** One harmful release, recipe, or author. A client neither imports nor runs what it covers. */
export const RecipeRevocationSchema = v.object({
  /**
   * What `target` names. `release` is a content hash, so it also covers a copy without a token. `recipe` is a recipe id and
   * covers its later versions. `author` is an author id and covers each recipe of the author.
   */
  scope: v.picklist(['release', 'recipe', 'author']),
  target: v.string(),
  /** An owner and an author name this case when they ask about the block. */
  caseId: v.string(),
  /** Free text of an operator. A client shows it as it is. */
  reason: v.string(),
  revokedAt: v.pipe(v.string(), v.isoTimestamp()),
})

export type RecipeRevocation = v.InferOutput<typeof RecipeRevocationSchema>

/** The payload of a `revocations` token. It is the complete list. */
export const RecipeRevocationListSchema = v.object({
  issuer: v.string(),
  /** Grows with each change of the list. A client never replaces its list with one of a lower number. */
  sequence: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** Tells how old the list of a client is. */
  issuedAt: v.pipe(v.string(), v.isoTimestamp()),
  /** A reader skips an entry that it does not know, for example one with a later scope, and keeps the others. */
  records: v.pipe(v.array(v.unknown()), v.transform(records => records.filter((record): record is RecipeRevocation => v.is(RecipeRevocationSchema, record)))),
})

export type RecipeRevocationList = v.InferOutput<typeof RecipeRevocationListSchema>

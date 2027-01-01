import type { Plugin } from 'vite'

import { resolve } from 'node:path'
import { cwd } from 'node:process'

import { errorMessageFrom } from '@moeru/std'
import { RecipeKeyEndorsementSchema, recipeSigningAlgorithm, RecipeTokenSchema } from '@proj-airi/server-sdk-shared'
import { loadEnv } from 'vite'

import * as v from 'valibot'

// NOTICE:
// Node loads this file from the Vite configs without a bundler, and Node does not resolve extensionless relative
// imports. So this file imports nothing relative.
// Source: `packages/stage-shared/src/analytics/sentry-vite.ts` has the same limit.
// Removal condition: when the Vite configs load through a bundler that resolves extensionless imports.

const answerSchema = v.object({
  keys: v.array(v.object({ ...RecipeKeyEndorsementSchema.entries.key.entries, revocation: v.nullish(RecipeTokenSchema) })),
})

/**
 * The public keys of Cloud, or `undefined` while Cloud has no recipe signatures. A key that leaked stays with its
 * revocation, so the client finds the signatures that need a new one. It throws when Cloud does not answer.
 */
async function signingKeysOf(cloudUrl: string) {
  const url = `${cloudUrl}/v1/recipe-signatures/keys`
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  // NOTICE:
  // A build goes on without keys while Cloud has no recipe signatures.
  // Cloud answers 401 for a route that it does not have, and 503 for signatures without a master key.
  // Source: `GET https://cloud.airi.build/v1/recipe-signatures/keys` on 2026-12-31.
  // Removal condition: when production Cloud answers this route with a key.
  if (response.status === 401 || response.status === 503)
    return undefined
  if (!response.ok)
    throw new Error(`${url} answered ${response.status}.`)
  return v.parse(answerSchema, await response.json()).keys.filter(key => key.alg === recipeSigningAlgorithm).map(({ kid, alg, pub, revocation }) => ({ kid, alg, pub, ...(revocation ? { revocation } : {}) }))
}

/**
 * Puts the public keys that verify signed recipes into the client, as `import.meta.env.RECIPE_SIGNING_KEYS`.
 *
 * The keys come from the Cloud that the client talks to, so a preview for a development server trusts only the keys of
 * that server. The address is `VITE_CLOUD_URL` as the client reads it: from the environment of the process, or else from
 * the `.env` files of the build. A client without keys hides the signatures.
 *
 * A build fails when Cloud does not answer, so no release loses its keys unnoticed. The dev server starts without them.
 */
export function recipeSigningKeys(): Plugin {
  return {
    name: 'airi-recipe-signing-keys',
    async config({ root = cwd(), envDir = root }, { command, mode }) {
      const { VITE_CLOUD_URL } = loadEnv(mode, envDir && resolve(root, envDir), 'VITE_CLOUD_URL')
      const cloudUrl = VITE_CLOUD_URL || 'https://cloud.airi.build'
      const keys = await signingKeysOf(cloudUrl).catch((error) => {
        if (command === 'build')
          throw new Error('The public keys of signed recipes did not load.', { cause: error })
        console.warn('[recipe-signing-keys] The public keys of signed recipes did not load:', errorMessageFrom(error))
        return []
      })
      if (!keys)
        console.warn(`[recipe-signing-keys] ${cloudUrl} has no recipe signatures. This client hides them.`)
      return { define: { 'import.meta.env.RECIPE_SIGNING_KEYS': JSON.stringify(keys ?? []) } }
    },
  }
}

import type { Plugin } from 'vite'

import { errorMessageFrom } from '@moeru/std'
import { RecipeKeyEndorsementSchema, recipeSigningAlgorithm } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

// NOTICE:
// Node loads this file from the Vite configs without a bundler, and Node does not resolve extensionless relative
// imports. So this file imports nothing relative.
// Source: `packages/stage-shared/src/analytics/sentry-vite.ts` has the same limit.
// Removal condition: when the Vite configs load through a bundler that resolves extensionless imports.

const answerSchema = v.object({
  keys: v.array(v.object({ ...RecipeKeyEndorsementSchema.entries.key.entries, revocation: v.optional(v.unknown()) })),
})

/**
 * Puts the public keys that verify signed recipes into the client, as `import.meta.env.RECIPE_SIGNING_KEYS`.
 *
 * The keys come from the Cloud that the client talks to, so a preview for a development server trusts only the keys of
 * that server. A key that says it leaked stays out. A client without keys hides the signatures.
 *
 * A build fails when Cloud does not answer, so no release loses its keys unnoticed. The dev server starts without them.
 */
export function recipeSigningKeys(options: {
  /**
   * The origin of Cloud.
   *
   * @default 'https://cloud.airi.build'
   */
  cloudUrl?: string
} = {}): Plugin {
  const url = `${options.cloudUrl || 'https://cloud.airi.build'}/v1/recipe-signatures/keys`

  async function load() {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    // NOTICE:
    // A build goes on without keys while Cloud has no recipe signatures.
    // Cloud answers 401 for a route that it does not have, and 503 for signatures without a master key.
    // Source: `GET https://cloud.airi.build/v1/recipe-signatures/keys` on 2026-12-31.
    // Removal condition: when production Cloud answers this route with a key.
    if (response.status === 401 || response.status === 503) {
      console.warn(`[recipe-signing-keys] ${url} answered ${response.status}. This client hides the signatures of recipes.`)
      return []
    }
    if (!response.ok)
      throw new Error(`${url} answered ${response.status}.`)
    return v.parse(answerSchema, await response.json()).keys.filter(key => key.alg === recipeSigningAlgorithm && !key.revocation).map(({ kid, alg, pub }) => ({ kid, alg, pub }))
  }

  return {
    name: 'airi-recipe-signing-keys',
    async config(_config, { command }) {
      const keys = await load().catch((error) => {
        if (command === 'build')
          throw new Error('The public keys of signed recipes did not load.', { cause: error })
        console.warn('[recipe-signing-keys] The public keys of signed recipes did not load:', errorMessageFrom(error))
        return []
      })
      return { define: { 'import.meta.env.RECIPE_SIGNING_KEYS': JSON.stringify(keys) } }
    },
  }
}

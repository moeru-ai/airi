import type { Recipe } from '@proj-airi/core-agent'

import type { CardScript } from './script'

/**
 * The loaded module of each recipe, for the tools of the recipes and the runtime of their parts. A module loads once
 * and stays until its recipe changes the module or leaves the usable recipes. A caller reads a script and uses it at
 * once, without an await between, so a release never frees a script in use.
 */
const loaded = new Map<string, { module: string, script: Promise<CardScript> }>()

/** The loaded module of a recipe. A module that failed leaves the cache, so a fixed module loads on the next call. */
export function recipeScriptOf(recipe: Pick<Recipe, 'id' | 'module'>): Promise<CardScript> {
  const module = recipe.module ?? ''
  const cached = loaded.get(recipe.id)
  if (cached?.module === module)
    return cached.script
  if (cached)
    void cached.script.then(script => script.dispose(), () => {})
  const script: Promise<CardScript> = import('./script').then(({ CardScript }) => CardScript.load(
    module,
    `recipe-${recipe.id}.js`,
    // A recipe that left the usable ones while QuickJS loaded is no longer in the cache, for example after a block.
    () => loaded.get(recipe.id)?.script === script,
  ))
  loaded.set(recipe.id, { module, script })
  script.catch(() => {
    if (loaded.get(recipe.id)?.script === script)
      loaded.delete(recipe.id)
  })
  return script
}

/** The runtime of the parts calls it when the usable recipes change, so a recipe that leaves frees its QuickJS runtime. */
export function keepRecipeScripts(ids: ReadonlySet<string>) {
  for (const [id, entry] of loaded) {
    if (ids.has(id))
      continue
    loaded.delete(id)
    void entry.script.then(script => script.dispose(), () => {})
  }
}

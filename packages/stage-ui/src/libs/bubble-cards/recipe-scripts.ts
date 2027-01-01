import type { Recipe } from '@proj-airi/core-agent'

import type { CardScript } from './script'

/** A recipe as its code runs: which recipe, and which code. */
export type RunningRecipe = Pick<Recipe, 'id' | 'module'>

/** Gives the loaded module of a recipe. It rejects when the recipe does not run with this code now. */
export type RecipeScriptOf = (recipe: RunningRecipe) => Promise<CardScript>

/**
 * The loaded module of each recipe, for the tools of the recipes and the runtime of their parts. A module loads once and
 * stays until its recipe changes the module or {@link keep} leaves the recipe out.
 *
 * The class only reuses and frees modules. `runs` decides before every evaluation whether a recipe runs with its code
 * now, so a caller that held a recipe during a wait never runs a version that stopped.
 */
export class RecipeScripts {
  private readonly loaded = new Map<string, { module: string, script: Promise<CardScript> }>()

  constructor(private readonly runs: (recipe: RunningRecipe) => boolean) {}

  /** A caller uses the script at once, without an await between, so {@link keep} never frees a script in use. */
  async of({ id, module = '' }: RunningRecipe): Promise<CardScript> {
    const mayRun = () => this.runs({ id, module })
    // A version that stopped must not take the place of the loaded one.
    if (!mayRun())
      throw new Error(`The recipe ${id} changed its code or stopped.`)
    const cached = this.loaded.get(id)
    if (cached?.module === module)
      return cached.script
    this.free(id)
    const script = import('./script').then(({ CardScript }) => CardScript.load(module, `recipe-${id}.js`, mayRun))
    this.loaded.set(id, { module, script })
    // A module that failed leaves the cache, so a fixed module loads on the next call.
    script.catch(() => {
      if (this.loaded.get(id)?.script === script)
        this.loaded.delete(id)
    })
    return script
  }

  /** Frees the module of each recipe that `ids` leaves out. */
  keep(ids: ReadonlySet<string>) {
    for (const id of [...this.loaded.keys()].filter(id => !ids.has(id)))
      this.free(id)
  }

  private free(id: string) {
    void this.loaded.get(id)?.script.then(script => script.dispose(), () => {})
    this.loaded.delete(id)
  }
}

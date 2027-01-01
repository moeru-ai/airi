import type { MaybeRefOrGetter } from 'vue'

import type { BubbleCardEntry, BubbleCardOwner } from '../../../libs/bubble-cards'
import type { CardScript } from '../../../libs/bubble-cards/script'
import type { Recipe } from '../../../stores/recipes'
import type { ApprovalRow } from '../../../tools/approval'

import { errorMessageFrom } from '@moeru/std'
import { effectScope, nextTick, onScopeDispose, readonly, shallowRef, toValue, watch } from 'vue'

import { recipeCardKind } from '../../../libs/bubble-cards'
import { useRecipesStore } from '../../../stores/recipes'
import { chatBubbleCards, defineScriptCard } from './bubble-cards'

/**
 * What makes the cards of a preview. Without `shown`, the cards belong to the stored recipe `id`, and follow its block.
 *
 * A card of the chat outlives the change that it shows, so it brings the version that it showed in `shown`. A card from
 * before the app kept versions has `unknown`.
 */
export type RecipeCardSource = Pick<Recipe, 'id' | 'module' | 'cards'> & { shown?: NonNullable<ApprovalRow['cards']>['version'] | 'unknown' }

/** The cards of a recipe with the script that draws them. `dispose` frees the script. */
export interface LoadedRecipeCards {
  entries: BubbleCardEntry[]
  /** The recipe fields that made these cards, so a preview knows whether they still fit its recipe. */
  source: string
  dispose: () => void
}

function isBlocked({ id, shown }: RecipeCardSource): boolean {
  const { blocked, blockOfVersion, revocations } = useRecipesStore()
  if (!shown)
    return blocked.has(id)
  // Nothing tells whether a list covers an unknown version, so its cards show their text as soon as there is a list.
  return shown === 'unknown' ? revocations.length > 0 : blockOfVersion(shown) !== undefined
}

/** What makes the cards of a recipe, as one value to compare. */
function sourceOf(recipe: RecipeCardSource) {
  return JSON.stringify([recipe.id, recipe.module, recipe.cards, isBlocked(recipe)])
}

/**
 * The cards of a recipe, ready for the card table or for a preview. The card scripts share one load of the recipe
 * module. A module that does not load leaves the cards out, so their parts fall to their text. A module that `mayRun`
 * refuses does the same.
 *
 * @param recipe What makes the cards.
 * @param mayRun Whether the code can run now. It answers before each run.
 * @default mayRun refuses a blocked recipe, as a preview needs it
 */
export async function loadRecipeCards(recipe: RecipeCardSource, mayRun = () => !isBlocked(recipe)): Promise<LoadedRecipeCards> {
  const cards = recipe.cards ?? []
  const owner: BubbleCardOwner = { type: 'recipe', id: recipe.id }
  // A block can start or end while the module loads. A preview compares `source` with the recipe of then, and loads again.
  const source = sourceOf(recipe)
  let script: CardScript | undefined
  if (recipe.module && cards.length > 0 && mayRun()) {
    try {
      // QuickJS loads only for a recipe with card scripts, so the chat does not carry it until one comes.
      const { CardScript } = await import('../../../libs/bubble-cards/script')
      script = await CardScript.load(recipe.module, `recipe-${recipe.id}.js`, mayRun)
    }
    catch (error) {
      console.warn(`[recipes] The module of the recipe "${recipe.id}" did not load:`, errorMessageFrom(error))
    }
  }
  const entries = script
    ? cards.map(card => defineScriptCard({ kind: recipeCardKind(recipe.id, card.name), owner, script: script!, name: card.name }))
    : []
  return { entries, source, dispose: () => script?.dispose() }
}

/**
 * The cards of one recipe, outside the card table, for a preview that draws a recipe before it is usable.
 *
 * `loaded` turns on once the first cards are ready, also when the module did not load and there are none. A recipe that
 * changes keeps its cards until the new ones are ready.
 *
 * @param recipe The recipe. Its cards load again when its module or its cards change, or when a block starts or ends.
 * @param first The cards of `recipe` that the caller loaded, so the preview draws them in its first frame. The caller
 * disposes them.
 */
export function useRecipeCards(recipe: MaybeRefOrGetter<RecipeCardSource>, first?: LoadedRecipeCards) {
  const ready = first?.source === sourceOf(toValue(recipe)) ? first : undefined
  const entries = shallowRef<readonly BubbleCardEntry[]>(ready?.entries ?? [])
  const loaded = shallowRef(Boolean(ready))
  let release = () => {}
  let generation = 0
  watch(() => sourceOf(toValue(recipe)), async () => {
    const current = ++generation
    const next = await loadRecipeCards(toValue(recipe))
    // A newer recipe came while this one loaded, so this one goes at once.
    if (current !== generation) {
      next.dispose()
      return
    }
    const releaseShown = release
    entries.value = next.entries
    release = next.dispose
    loaded.value = true
    // The old cards draw until the new ones take their place.
    await nextTick()
    releaseShown()
  }, { immediate: !ready })
  onScopeDispose(() => {
    generation++
    release()
  })
  return { entries, loaded }
}

let registrations = 0
let stopRegistrations: (() => void) | undefined
/** The table holds the cards of the usable recipes as they are now. It is false while a module loads. */
const registrationsSettled = shallowRef(false)

/**
 * Registers the cards of the usable recipes in the card table of the chat, while a chat view shows. A recipe that is
 * turned off, deleted, or changed withdraws its cards, and its parts show their text until new cards come.
 *
 * Every chat view of a window calls it. The first one starts the registrations, and the last one stops them, so the
 * table never holds a kind twice.
 *
 * Returns `settled`. While it is true, a kind without a card has none, and no module that still loads can bring one.
 */
export function useRecipeCardRegistrations() {
  registrations++
  if (registrations === 1) {
    const recipes = useRecipesStore()
    const scope = effectScope(true)
    scope.run(() => {
      /** The registered recipes by id, with the source that made their cards. */
      const registered = new Map<string, { source: string, withdraw: () => void }>()
      let generation = 0
      watch(() => recipes.usable.filter(recipe => recipe.cards?.length), async (usable) => {
        const current = ++generation
        registrationsSettled.value = false
        const wanted = new Map(usable.map(recipe => [recipe.id, { recipe, source: JSON.stringify([recipe.module, recipe.cards]) }]))
        for (const [id, entry] of registered) {
          if (wanted.get(id)?.source !== entry.source) {
            entry.withdraw()
            registered.delete(id)
          }
        }
        for (const [id, { recipe, source }] of wanted) {
          if (registered.has(id))
            continue
          const loaded = await loadRecipeCards(recipe, () => recipes.runs(recipe))
          // The recipes changed while the module loaded. The newer run registers them.
          if (current !== generation) {
            loaded.dispose()
            return
          }
          // A card that the table refuses, for example a second card of one name, withdraws the cards of its recipe
          // that went in before it, so none of them stays in the table without a way out.
          const withdrawals: Array<() => void> = []
          try {
            for (const entry of loaded.entries)
              withdrawals.push(chatBubbleCards.use(entry))
          }
          catch (error) {
            withdrawals.forEach(withdraw => withdraw())
            loaded.dispose()
            console.warn(`[recipes] The cards of the recipe "${id}" did not register:`, errorMessageFrom(error))
            continue
          }
          registered.set(id, {
            source,
            withdraw: () => {
              withdrawals.forEach(withdraw => withdraw())
              loaded.dispose()
            },
          })
        }
        registrationsSettled.value = true
      }, { immediate: true })
      onScopeDispose(() => {
        generation++
        registrationsSettled.value = false
        registered.forEach(entry => entry.withdraw())
        registered.clear()
      })
    })
    stopRegistrations = () => scope.stop()
  }
  onScopeDispose(() => {
    registrations--
    if (registrations === 0) {
      stopRegistrations?.()
      stopRegistrations = undefined
    }
  })
  return { settled: readonly(registrationsSettled) }
}

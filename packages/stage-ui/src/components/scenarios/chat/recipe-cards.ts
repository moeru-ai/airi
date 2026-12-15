import type { MaybeRefOrGetter } from 'vue'

import type { BubbleCardEntry, BubbleCardOwner } from '../../../libs/bubble-cards'
import type { CardScript } from '../../../libs/bubble-cards/script'
import type { Recipe } from '../../../stores/recipes'

import { errorMessageFrom } from '@moeru/std'
import { effectScope, onScopeDispose, shallowRef, toValue, watch } from 'vue'

import { recipeCardKind } from '../../../libs/bubble-cards'
import { useRecipesStore } from '../../../stores/recipes'
import { chatBubbleCards, defineScriptCard } from './bubble-cards'

/** The fields of a recipe that make its cards. A proposal has them before it has a stored recipe. */
type RecipeCardSource = Pick<Recipe, 'id' | 'module' | 'cards'>

/**
 * The cards of a recipe, ready for the card table or for a preview. The card scripts share one load of the recipe
 * module. A module that does not load leaves the cards out, so their parts fall to their text. `dispose` frees it.
 */
export async function loadRecipeCards(recipe: RecipeCardSource): Promise<{ entries: BubbleCardEntry[], dispose: () => void }> {
  const cards = recipe.cards ?? []
  const owner: BubbleCardOwner = { type: 'recipe', id: recipe.id }
  let script: CardScript | undefined
  if (recipe.module && cards.length > 0) {
    try {
      // QuickJS loads only for a recipe with card scripts, so the chat does not carry it until one comes.
      const { CardScript } = await import('../../../libs/bubble-cards/script')
      script = await CardScript.load(recipe.module, `recipe-${recipe.id}.js`)
    }
    catch (error) {
      console.warn(`[recipes] The module of the recipe "${recipe.id}" did not load:`, errorMessageFrom(error))
    }
  }
  const entries = script
    ? cards.map(card => defineScriptCard({ kind: recipeCardKind(recipe.id, card.name), owner, script: script!, name: card.name, example: card.example }))
    : []
  return { entries, dispose: () => script?.dispose() }
}

/**
 * The cards of one recipe, for a preview or a row of Settings. They draw outside the card table. A new recipe loads
 * new cards, and the old module goes.
 */
export function useRecipeCards(recipe: MaybeRefOrGetter<RecipeCardSource | undefined>) {
  const entries = shallowRef<readonly BubbleCardEntry[]>([])
  let release = () => {}
  let generation = 0
  watch(() => {
    const value = toValue(recipe)
    return value && JSON.stringify([value.id, value.module, value.cards])
  }, async () => {
    const current = ++generation
    const value = toValue(recipe)
    release()
    release = () => {}
    entries.value = []
    if (!value?.cards?.length)
      return
    const loaded = await loadRecipeCards(value)
    // A newer recipe came while this one loaded, so this one goes at once.
    if (current !== generation) {
      loaded.dispose()
      return
    }
    entries.value = loaded.entries
    release = loaded.dispose
  }, { immediate: true })
  onScopeDispose(() => {
    generation++
    release()
  })
  return entries
}

let registrations = 0
let stopRegistrations: (() => void) | undefined

/**
 * Registers the cards of the usable recipes in the card table of the chat, while a chat view shows. A recipe that is
 * turned off, deleted, or changed withdraws its cards, and its parts show their text until new cards come.
 *
 * Every chat view of a window calls it. The first one starts the registrations, and the last one stops them, so the
 * table never holds a kind twice.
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
          const loaded = await loadRecipeCards(recipe)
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
      }, { immediate: true })
      onScopeDispose(() => {
        generation++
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
}

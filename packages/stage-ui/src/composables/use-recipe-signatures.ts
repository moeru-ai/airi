import type { Recipe } from '@proj-airi/core-agent'

import type { RecipeJudge, RecipeSignatureView } from '../libs/recipe-signature'

import { computed, shallowRef, toRaw, watch } from 'vue'

import { signatureViewOf } from '../libs/recipe-signature'
import { useRecipeSignaturesStore } from '../stores/recipe-signatures'

/** The last result of each stored recipe, so a page that opens after another one shows it in its first frame. */
const lastViews = new WeakMap<Recipe, { judge: RecipeJudge | undefined, view: RecipeSignatureView }>()

const NO_VIEWS: readonly RecipeSignatureView[] = Object.freeze([])

async function lookAt(recipe: Recipe, judge: RecipeJudge | undefined) {
  const view = await signatureViewOf(recipe, judge)
  lastViews.set(toRaw(recipe), { judge, view })
  return view
}

/**
 * A page that calls it asks Cloud for the newest keys and nicknames. It also gives the recipes that only a leaked key
 * signed a new signature.
 */
export function useRecipeSignatures(recipes: () => readonly Recipe[]) {
  const signatures = useRecipeSignaturesStore()
  const views = shallowRef<ReadonlyMap<string, RecipeSignatureView>>()

  watch([recipes, () => signatures.judge, () => signatures.available] as const, async ([list, judge, available], _before, onCleanup) => {
    const known = list.flatMap((recipe) => {
      const last = lastViews.get(toRaw(recipe))
      return last && last.judge === judge ? [[recipe.id, last.view] as const] : []
    })
    if (available && known.length === list.length) {
      views.value = new Map(known)
      return
    }
    let stale = false
    onCleanup(() => stale = true)
    const next = available ? new Map(await Promise.all(list.map(async recipe => [recipe.id, await lookAt(recipe, judge)] as const))) : undefined
    // A newer recipe or a newer key started another run.
    if (!stale)
      views.value = next
  }, { immediate: true })

  void signatures.refresh()
  // A token needs a new signature also while its recipe is changed, because the next signature names it as the source.
  watch([() => signatures.judge, recipes] as const, ([judge, list]) => {
    if (judge)
      list.forEach(recipe => void signatures.renew(recipe))
  }, { immediate: true })

  const authorIds = computed(() => {
    const ids = new Set<string>()
    for (const { release } of views.value?.values() ?? NO_VIEWS) {
      if (!release)
        continue
      ids.add(release.author.id)
      release.sources?.forEach(source => ids.add(source.author.id))
    }
    return [...ids].sort().join('\n')
  })
  watch([authorIds, () => signatures.signedIn] as const, ([ids]) => {
    if (ids)
      void signatures.lookUpAuthors(ids.split('\n'))
  }, { immediate: true })

  return views
}

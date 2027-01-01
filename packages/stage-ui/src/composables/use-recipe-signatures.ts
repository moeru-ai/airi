import type { Recipe } from '@proj-airi/core-agent'

import type { RecipeJudge, RecipeSignatureView } from '../libs/recipe-signature'

import { computed, shallowRef, toRaw, watch } from 'vue'

import { signatureViewOf } from '../libs/recipe-signature'
import { useRecipeSignaturesStore } from '../stores/recipe-signatures'

/** The last result of each stored recipe, so a page that opens after another one shows it in its first frame. */
const lastViews = new WeakMap<Recipe, { judge: RecipeJudge | undefined, view: RecipeSignatureView }>()

async function lookAt(recipe: Recipe, judge: RecipeJudge | undefined) {
  const view = await signatureViewOf(recipe, judge)
  lastViews.set(toRaw(recipe), { judge, view })
  return view
}

/**
 * What the owner can know about the signature of each recipe, by recipe id, as long as a page shows them.
 *
 * The page gets the newest keys and nicknames when it opens. A recipe that only a leaked key signed gets a new signature.
 * `views` is `undefined` until every recipe has its first result, and always while the client shows no signatures.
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

  const authorIds = computed(() => [...new Set([...views.value?.values() ?? []].flatMap(({ release }) => release
    ? [release.author.id, ...release.sources?.map(source => source.author.id) ?? []]
    : []))].sort().join('\n'))
  watch([authorIds, () => signatures.signedIn] as const, ([ids]) => {
    if (ids)
      void signatures.lookUpAuthors(ids.split('\n'))
  }, { immediate: true })

  return views
}

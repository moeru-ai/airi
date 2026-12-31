import type { Recipe, RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

/** Approves a recipe that waits, from any page of the recipes, and tells the owner why an approval did nothing. */
export function useRecipeApproval() {
  const { t } = useI18n()
  const recipesStore = useRecipesStore()

  /** `shown` is the content that the owner saw. The store saves nothing when the record differs from it. */
  return async function approve(recipe: Recipe, shown: RecipeFields) {
    const result = await recipesStore.accept(recipe.id, shown)
    if (result === 'stale')
      toast.error(t('settings.pages.modules.memory-long-term.recipes.approve_stale', { name: recipe.name }))
    else if (result === 'name-taken')
      toast.error(t('settings.pages.modules.memory-long-term.recipes.approve_name_taken', { name: shown.name }))
    return result
  }
}

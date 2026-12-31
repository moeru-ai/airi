import type { RecipeContentKey } from '@proj-airi/stage-ui/libs/recipe-content'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

/** The name of each content field of a recipe, as the edit page shows it. */
export function useRecipeFieldLabels() {
  const { t } = useI18n()
  return computed<Record<RecipeContentKey, string>>(() => ({
    name: t('settings.pages.modules.memory-long-term.recipes.add.name'),
    description: t('settings.pages.modules.memory-long-term.recipes.add.description'),
    instructions: t('settings.pages.modules.memory-long-term.recipes.add.instructions'),
    decision: t('settings.pages.modules.memory-long-term.recipes.decision.question'),
    keywords: t('settings.pages.modules.memory-long-term.recipes.add.keywords.label'),
    background: t('settings.pages.modules.memory-long-term.recipes.background.label'),
    module: t('settings.pages.modules.memory-long-term.recipes.code.module'),
    cards: t('settings.pages.modules.memory-long-term.recipes.code.cards'),
    permissions: t('settings.pages.modules.memory-long-term.recipes.permissions.title'),
  }))
}

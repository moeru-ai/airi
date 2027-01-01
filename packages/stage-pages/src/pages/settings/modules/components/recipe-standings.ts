import type { RecipeStanding } from '@proj-airi/stage-ui/libs/recipe-signature'
import type { Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

/** Amber says that nothing confirmed the signature yet. Red says that something is wrong. A valid signature is no praise of the content, so it gets no green. */
export type RecipeStandingTone = 'neutral' | 'warning' | 'danger'

const TONES: Record<RecipeStanding, RecipeStandingTone> = {
  unsigned: 'neutral',
  changed: 'neutral',
  valid: 'neutral',
  unchecked: 'warning',
  foreign: 'warning',
  newer: 'warning',
  invalid: 'danger',
}

/** It leaves out the sign-in, because the page offers a signed-out owner the way to sign in for such a recipe. */
export function isSignable(recipe: Recipe, standing: RecipeStanding, blocked: boolean) {
  return recipe.approved && !blocked && ['unsigned', 'changed', 'invalid'].includes(standing)
}

export function useRecipeStandings() {
  const { t } = useI18n()
  const labels = computed<Record<RecipeStanding, string>>(() => ({
    unsigned: t('settings.pages.modules.memory-long-term.recipes.signature.standings.unsigned'),
    changed: t('settings.pages.modules.memory-long-term.recipes.signature.standings.changed'),
    valid: t('settings.pages.modules.memory-long-term.recipes.signature.standings.valid'),
    unchecked: t('settings.pages.modules.memory-long-term.recipes.signature.standings.unchecked'),
    foreign: t('settings.pages.modules.memory-long-term.recipes.signature.standings.foreign'),
    newer: t('settings.pages.modules.memory-long-term.recipes.signature.standings.newer'),
    invalid: t('settings.pages.modules.memory-long-term.recipes.signature.standings.invalid'),
  }))
  return { labels, tones: TONES }
}

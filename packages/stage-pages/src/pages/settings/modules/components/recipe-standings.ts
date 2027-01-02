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

// @unocss-include UnoCSS does not read the TypeScript files of this package, so the icons need this mark.
/** The look of each tone. The neutral one takes the text color of its place. */
export const STANDING_TONES: Record<RecipeStandingTone, { text: string, icon: string }> = {
  neutral: { text: '', icon: '' },
  warning: { text: 'text-amber-700 dark:text-amber-300', icon: 'i-mingcute:warning-fill text-amber-500 dark:text-amber-400' },
  danger: { text: 'text-red-700 dark:text-red-300', icon: 'i-mingcute:close-circle-fill text-red-500 dark:text-red-400' },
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

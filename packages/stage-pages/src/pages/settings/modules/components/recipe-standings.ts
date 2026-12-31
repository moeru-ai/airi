import type { RecipeStanding } from '@proj-airi/stage-ui/libs/recipe-signature'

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

/** The short label and the tone of each standing of a signature, for the list, the edit page, and the signature page. */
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
  return { labels, toneOf: (standing: RecipeStanding) => TONES[standing] }
}

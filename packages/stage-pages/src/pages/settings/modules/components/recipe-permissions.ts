import type { RecipePermission } from '@proj-airi/stage-ui/stores/recipes'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

// @unocss-include UnoCSS does not read the TypeScript files of this package, so the icons need this mark.
export const RECIPE_PERMISSION_ICONS: Record<RecipePermission['kind'], string> = {
  network: 'i-mingcute:world-2-line',
  files: 'i-mingcute:folder-open-line',
  model: 'i-mingcute:ai-line',
  timers: 'i-mingcute:alarm-2-line',
  tools: 'i-mingcute:tool-line',
}

/** The name of each capability that a recipe can declare. */
export function useRecipePermissionLabels() {
  const { t } = useI18n()
  return computed<Record<RecipePermission['kind'], string>>(() => ({
    network: t('settings.pages.modules.memory-long-term.recipes.permissions.kinds.network'),
    files: t('settings.pages.modules.memory-long-term.recipes.permissions.kinds.files'),
    model: t('settings.pages.modules.memory-long-term.recipes.permissions.kinds.model'),
    timers: t('settings.pages.modules.memory-long-term.recipes.permissions.kinds.timers'),
    tools: t('settings.pages.modules.memory-long-term.recipes.permissions.kinds.tools'),
  }))
}

import type { SettingsSearchModule } from '@proj-airi/stage-ui/libs/settings-search'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'

import { moduleModelItems } from './module-model-search'

export const screenSearchKey = settingsSearchItemKey('vision', 'screen')

/** The vision page, with its vision providers and their models. */
export default {
  routes: [{
    path: '/settings/modules/vision',
    items: async ({ t }) => {
      const models = await moduleModelItems('vision', useProviderStore().moduleVisionProvidersMetadata)
      if (!isCustomProvidersDisabled())
        return models
      const title = t('settings.pages.modules.vision.screen.title')
      const minecraft = t('settings.pages.modules.vision.screen.minecraft')
      const factorio = t('settings.pages.modules.vision.screen.factorio')
      return [{ key: screenSearchKey, title: `${title} · ${minecraft} / ${factorio}` }, ...models]
    },
  }],
} satisfies SettingsSearchModule

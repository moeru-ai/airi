import type { SettingsSearchModule } from '@proj-airi/stage-ui/libs/settings-search'
import type { SyncCategory } from '@proj-airi/stage-ui/stores/sync-preferences'

import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { syncCategories } from '@proj-airi/stage-ui/stores/sync-preferences'

/** The marker of a sync switch. The sync section and this module share it. */
export function syncSearchKey(category: SyncCategory) {
  return settingsSearchItemKey('sync', category)
}

export function syncTitle(category: SyncCategory, t: (key: string) => string) {
  return category === 'characters'
    ? t('settings.pages.account.sync.items.characters.title')
    : t('settings.pages.account.sync.items.settings.title')
}

/** The account page, with its sync switches by their titles. */
export default {
  routes: [{
    path: '/settings/account',
    items: ({ t }) => syncCategories.map(category => ({ title: syncTitle(category, t), key: syncSearchKey(category) })),
  }],
} satisfies SettingsSearchModule

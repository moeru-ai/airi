import type { SettingsSearchModule } from '@proj-airi/stage-ui/libs/settings-search'

import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { toolOfCard, useToolCardsStore } from '@proj-airi/stage-ui/stores/tool-cards'

/** The marker of a card's row. The page and its module share it. */
export function toolCardSearchKey(key: string) {
  return settingsSearchItemKey('tool-card', key)
}

/** A tool can have one card for each shape of its results, so a card is found by its tool and its name. */
export default {
  routes: [{
    path: '/settings/modules/tool-cards',
    items: () => useToolCardsStore().cards.map(card => ({ title: card.name ? `${toolOfCard(card)} · ${card.name}` : toolOfCard(card), key: toolCardSearchKey(card.key) })),
  }],
} satisfies SettingsSearchModule

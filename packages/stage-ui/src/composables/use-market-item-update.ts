import type { MarketItemSource } from '../libs/market-items'

import { storeToRefs } from 'pinia'
import { ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import { MARKET_CARD_UPDATES_FLAG } from '../libs/feature-flags'
import { acquireMarketItem } from '../libs/market-items'
import { useAuthStore } from '../stores/auth'
import { useFeatureFlagsStore } from '../stores/feature-flags'

/**
 * The new-version notice and the update action of items from the market: characters, models, and backgrounds.
 *
 * The update reaches Cloud, so the notice rolls out behind `market-card-updates`. The source of an item shows without
 * the flag. The update gets the item again, and account sync brings the new version to every device.
 *
 * A character asks first: `requestUpdate` holds the item, and only `confirmUpdate` replaces it.
 */
export function useMarketItemUpdate() {
  const { t } = useI18n()
  const featureFlags = useFeatureFlagsStore()
  const { isAuthenticated } = storeToRefs(useAuthStore())
  /** The items whose update request runs, by market item id. */
  const updating = ref<string[]>([])

  /** The author published a newer version, and this user can get it now. */
  function canUpdate(source: MarketItemSource | undefined) {
    return !!source?.hasUpdate && featureFlags.isEnabled(MARKET_CARD_UPDATES_FLAG.key) && isAuthenticated.value
  }

  function isUpdating(source: MarketItemSource | undefined) {
    return !!source && updating.value.includes(source.itemId)
  }

  async function update(source: MarketItemSource | undefined) {
    if (!source || isUpdating(source))
      return
    updating.value = [...updating.value, source.itemId]
    try {
      await acquireMarketItem(source.itemId)
      toast(t('settings.pages.card.market.update_started'))
    }
    catch (error) {
      console.error('[market] the update of a market item failed:', error)
      toast(t('settings.pages.card.market.update_failed'))
    }
    finally {
      updating.value = updating.value.filter(itemId => itemId !== source.itemId)
    }
  }

  /** The item that waits for the user to confirm its update. The new version replaces the user's own changes too. */
  const pendingUpdate = shallowRef<MarketItemSource>()

  function requestUpdate(source: MarketItemSource | undefined) {
    if (canUpdate(source) && !isUpdating(source))
      pendingUpdate.value = source
  }

  async function confirmUpdate() {
    const source = pendingUpdate.value
    pendingUpdate.value = undefined
    await update(source)
  }

  function cancelUpdate() {
    pendingUpdate.value = undefined
  }

  return { canUpdate, isUpdating, update, pendingUpdate, requestUpdate, confirmUpdate, cancelUpdate }
}

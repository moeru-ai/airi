import { errorMessageFrom } from '@moeru/std'
import { defineProfileSetting, getProfileSettingValue, setProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { useWindowFocus } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, watch } from 'vue'

import { authedFetch } from '../libs/auth-fetch'
import { MARKET_ACQUISITIONS_FLAG } from '../libs/feature-flags'
import { fetchAcquiredCharactersSince } from '../libs/market-acquisitions'
import { getCloudUrl } from '../libs/server'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useAiriCardStore } from './modules/airi-card'
import { useProfilesStore } from './profiles'

/** A slow Cloud request must not hold a delivery open. The next focus retries. */
const REQUEST_TIMEOUT_MS = 15_000

/**
 * The newest acquisition that this account already delivered. It syncs with the characters, so another device of the
 * account does not add a character again after the user deleted it.
 */
const DELIVERED_AT_SETTING_KEY = defineProfileSetting('market', 'acquisitions-delivered-at', { syncGroup: 'characters' })

/**
 * Delivers the characters that the user got on the market website into the characters of the account.
 *
 * State model:
 * - The market website records an acquisition in Cloud. Cloud never writes the cards of the user.
 * - When the account signs in and when the window gets focus, this store reads the acquisitions newer than the
 *   last delivery and adds each character as the user's own copy, as the market template does.
 * - The copy is the user's character. It does not follow later versions of the item. Getting the item again on the
 *   website delivers it again only when the copy no longer exists.
 *
 * Known gap: a new device can deliver before the synced cursor arrives, so a character that the user deleted on
 * another device can come back once on it. The fix needs a signal that the account settings finished their first sync.
 */
export const useMarketAcquisitionsStore = defineStore('market-acquisitions', () => {
  const auth = useAuthStore()
  const featureFlags = useFeatureFlagsStore()
  const cardStore = useAiriCardStore()
  const profilesStore = useProfilesStore()

  // A verified session is part of the gate, so the delivery starts again when a sign-in finishes verification.
  const enabled = computed(() => auth.isAuthenticated
    && auth.hasCredentials
    && auth.isSessionVerified
    && cardStore.ready
    && featureFlags.isEnabled(MARKET_ACQUISITIONS_FLAG.key))

  // A session change advances `generation`. A delivery that started for another account writes nothing.
  let generation = 0
  let running: Promise<void> | undefined

  async function run(requestGeneration: number) {
    // During a sign-in, the window can still hold the profile of the previous account. Deliver only into the profile
    // of the verified account, as the card sync does.
    const ownerId = auth.user?.id
    if (!ownerId || !auth.isSessionVerified)
      return
    const sessionVersion = auth.sessionVersion
    if (!await profilesStore.ensureAccountProfile(ownerId))
      return
    const isCurrent = () => requestGeneration === generation
      && auth.user?.id === ownerId
      && auth.sessionVersion === sessionVersion
      && profilesStore.canSyncAccount(ownerId)
    if (!isCurrent())
      return

    const since = getProfileSettingValue<string>(DELIVERED_AT_SETTING_KEY) ?? ''
    const page = await fetchAcquiredCharactersSince({
      cloudUrl: getCloudUrl(),
      fetch: authedFetch,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      since,
    })
    for (const character of page.characters) {
      if (!isCurrent())
        return
      await cardStore.addMarketCharacter(character.itemId, character.card)
    }
    if (isCurrent() && page.latestAcquiredAt)
      setProfileSettingValue(DELIVERED_AT_SETTING_KEY, page.latestAcquiredAt)
  }

  /** Adds the characters that the account got since the last delivery. Concurrent calls share one delivery. */
  async function deliver() {
    if (!enabled.value)
      return
    running ??= run(generation)
      .catch((cause) => {
        // The cursor stays, so the next sign-in or focus retries the same acquisitions.
        console.warn('Market acquisitions delivery failed', errorMessageFrom(cause) ?? 'Cloud request failed')
      })
      .finally(() => {
        running = undefined
      })
    return running
  }

  watch([() => auth.sessionVersion, () => auth.user?.id], () => {
    generation++
  }, { flush: 'sync' })
  watch(enabled, (value) => {
    if (value)
      void deliver()
  }, { immediate: true })
  watch(useWindowFocus(), (focused) => {
    if (focused)
      void deliver()
  })

  return { deliver }
})

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { useConfiguratorByModsChannelServer } from '../configurator'

// The settings that this module reads and writes.
defineProfileSetting('photon', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('photon', 'project-id', { syncGroup: 'providers' })
defineProfileSetting('photon', 'api-key', { syncGroup: 'providers', secret: true })

export const usePhotonStore = defineStore('photon', () => {
  const configurator = useConfiguratorByModsChannelServer()
  const enabled = useProfileSetting<boolean>('photon.enabled', false)
  const projectId = useProfileSetting<string>('photon.project-id', '')
  const apiKey = useProfileSetting<string>('photon.api-key', '')

  /** Sends the settings of the iMessage page to the `photon` module, which is the bot in `integrations/photon-bot`. */
  function saveSettings() {
    configurator.updateFor('photon', {
      enabled: enabled.value,
      projectId: projectId.value.trim(),
      apiKey: apiKey.value.trim(),
    })
  }

  const hasCredentials = computed(() => {
    return !!(projectId.value.trim() && apiKey.value.trim())
  })

  /** True while the integration is on and both values are present. It does not tell whether Photon accepts the key. */
  const configured = computed(() => !isCustomProvidersDisabled() && enabled.value && hasCredentials.value)

  /**
   * Turns the integration on or off at once, with the values that the fields hold.
   *
   * A switch that waits for Save can show on while the bot is off.
   */
  function setEnabled(value: boolean) {
    enabled.value = value
    saveSettings()
  }

  function resetState() {
    enabled.reset()
    projectId.reset()
    apiKey.reset()
    saveSettings()
  }

  return {
    enabled,
    projectId,
    apiKey,
    hasCredentials,
    configured,
    setEnabled,
    saveSettings,
    resetState,
  }
})

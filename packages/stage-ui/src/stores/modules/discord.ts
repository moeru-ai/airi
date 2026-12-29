import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { useConfiguratorByModsChannelServer } from '../configurator'

// The settings that this module reads and writes.
defineProfileSetting('discord', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('discord', 'token', { syncGroup: 'providers', secret: true })

export const useDiscordStore = defineStore('discord', () => {
  const configurator = useConfiguratorByModsChannelServer()
  const enabled = useProfileSetting<boolean>('discord.enabled', false)
  const token = useProfileSetting<string>('discord.token', '')

  function saveSettings() {
    // Data is automatically saved to localStorage via useLocalStorage
    // Also broadcast configuration to backend
    configurator.updateFor('discord', {
      token: token.value,
      enabled: enabled.value,
    })
  }

  const configured = computed(() => {
    return !isCustomProvidersDisabled() && !!token.value.trim()
  })

  function resetState() {
    enabled.reset()
    token.reset()
    saveSettings()
  }

  return {
    enabled,
    token,
    configured,
    saveSettings,
    resetState,
  }
})

import { defineDeviceSettingFamily, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { useConfiguratorByModsChannelServer } from '../configurator'

export function createGamingModuleStore(moduleName: string, defaultPort: number) {
  // The connection of a game bot belongs to this device, for example `factorio.server-address`.
  const settingKey = defineDeviceSettingFamily(moduleName)
  return defineStore(moduleName, () => {
    const configurator = useConfiguratorByModsChannelServer()

    const enabled = useDeviceSetting<boolean>(settingKey('enabled'), false)
    const serverAddress = useDeviceSetting<string>(settingKey('server-address'), '')
    const serverPort = useDeviceSetting<number | null>(settingKey('server-port'), defaultPort)
    const username = useDeviceSetting<string>(settingKey('username'), '')

    function saveSettings() {
      configurator.updateFor(moduleName, {
        enabled: enabled.value,
        serverAddress: serverAddress.value,
        serverPort: serverPort.value,
        username: username.value,
      })
    }

    function resetState() {
      enabled.reset()
      serverAddress.reset()
      serverPort.reset()
      username.reset()
      saveSettings()
    }

    const configured = computed(() => {
      return !!(serverAddress.value.trim() && username.value.trim() && serverPort.value !== null)
    })

    return { enabled, serverAddress, serverPort, username, configured, saveSettings, resetState }
  })
}

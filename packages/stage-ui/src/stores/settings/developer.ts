import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('developer', 'inspect-updater-diagnostics')
defineDeviceSetting('developer', 'show-tool-payloads-as-json')

export const useSettingsDeveloper = defineStore('settings-developer', () => {
  const inspectUpdaterDiagnostics = useDeviceSetting<boolean>('developer.inspect-updater-diagnostics', false)
  // Chat tool calls show their arguments and results as a JSON tree, not as the formatted fields, and cards in replies
  // offer their program. Owners without it see only the cards.
  const showToolPayloadsAsJson = useDeviceSetting<boolean>('developer.show-tool-payloads-as-json', false)

  function resetState() {
    inspectUpdaterDiagnostics.reset()
    showToolPayloadsAsJson.reset()
  }

  return {
    inspectUpdaterDiagnostics,
    showToolPayloadsAsJson,
    resetState,
  }
})

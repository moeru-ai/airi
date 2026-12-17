import { useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const useSettingsAnalytics = defineStore('settings-analytics', () => {
  const analyticsEnabled = useDeviceSetting<boolean>('telemetry/analytics-enabled', true)

  function resetState() {
    analyticsEnabled.reset()
  }

  return {
    analyticsEnabled,
    resetState,
  }
})

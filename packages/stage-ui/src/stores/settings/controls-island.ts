import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('window', 'always-on-top')
defineDeviceSetting('window', 'allow-visible-on-all-workspaces')
defineDeviceSetting('controls-island', 'icon-size')

export const useSettingsControlsIsland = defineStore('settings-controls-island', () => {
  const allowVisibleOnAllWorkspaces = useDeviceSetting<boolean>('window.allow-visible-on-all-workspaces', true)
  const alwaysOnTop = useDeviceSetting<boolean>('window.always-on-top', true)
  const controlsIslandIconSize = useDeviceSetting<'auto' | 'large' | 'small'>('controls-island.icon-size', 'auto')

  function resetState() {
    allowVisibleOnAllWorkspaces.reset()
    alwaysOnTop.reset()
    controlsIslandIconSize.reset()
  }

  return {
    allowVisibleOnAllWorkspaces,
    alwaysOnTop,
    controlsIslandIconSize,
    resetState,
  }
})

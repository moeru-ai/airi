import { useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const useSettingsControlsIsland = defineStore('settings-controls-island', () => {
  const allowVisibleOnAllWorkspaces = useDeviceSetting<boolean>('layout/allow-visible-on-all-workspaces', true)
  const alwaysOnTop = useDeviceSetting<boolean>('layout/always-on-top', true)
  const controlsIslandIconSize = useDeviceSetting<'auto' | 'large' | 'small'>('layout/controls-island.icon-size', 'auto')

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

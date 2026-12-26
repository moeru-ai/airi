import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('controls-island', 'fade-on-hover-enabled')
defineDeviceSetting('controls-island', 'dont-show-fade-notice')

export const useControlsIslandStore = defineStore('controls-island', () => {
  // Persist fade-on-hover preference per user
  const fadeOnHoverEnabled = useDeviceSetting<boolean>('controls-island.fade-on-hover-enabled', false)
  const dontShowItAgainNoticeFadeOnHover = useDeviceSetting<boolean>('controls-island.dont-show-fade-notice', false)

  function enableFadeOnHover() {
    fadeOnHoverEnabled.value = true
  }

  function disableFadeOnHover() {
    fadeOnHoverEnabled.value = false
  }

  return {
    fadeOnHoverEnabled,
    dontShowItAgainNoticeFadeOnHover,
    enableFadeOnHover,
    disableFadeOnHover,
  }
})

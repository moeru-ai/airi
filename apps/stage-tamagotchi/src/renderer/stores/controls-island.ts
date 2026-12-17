import { useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const useControlsIslandStore = defineStore('controls-island', () => {
  // Persist fade-on-hover preference per user
  const fadeOnHoverEnabled = useDeviceSetting<boolean>('layout/controls-island.fade-on-hover-enabled', false)
  const dontShowItAgainNoticeFadeOnHover = useDeviceSetting<boolean>('layout/controls-island.dont-show-fade-notice', false)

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

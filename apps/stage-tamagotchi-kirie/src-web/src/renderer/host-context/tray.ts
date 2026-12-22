import type { WatchSource } from 'vue'

import type { AiriTrayLabels } from '../../shared/eventa'

import { defineInvoke } from '@moeru/eventa'
import { watch } from 'vue'

import { airiTraySetLabels } from '../../shared/eventa'
import { initializeHostContext } from './owner'

type Translate = (key: string) => string

/** Translates the tray labels with the Electron tray keys. */
function createHostTrayLabels(t: Translate): AiriTrayLabels {
  return {
    show: t('tamagotchi.electron.tray.menu.labels.label.show'),
    adjustSizes: t('tamagotchi.electron.tray.menu.labels.label.adjust_sizes'),
    recommendedSize: t('tamagotchi.electron.tray.menu.labels.label.recommended_size'),
    fullHeight: t('tamagotchi.electron.tray.menu.labels.label.full_height'),
    halfHeight: t('tamagotchi.electron.tray.menu.labels.label.half_height'),
    fullScreen: t('tamagotchi.electron.tray.menu.labels.label.full_screen'),
    alignTo: t('tamagotchi.electron.tray.menu.labels.label.align_to'),
    center: t('tamagotchi.electron.tray.menu.labels.label.center'),
    topLeft: t('tamagotchi.electron.tray.menu.labels.label.top_left'),
    topRight: t('tamagotchi.electron.tray.menu.labels.label.top_right'),
    bottomLeft: t('tamagotchi.electron.tray.menu.labels.label.bottom_left'),
    bottomRight: t('tamagotchi.electron.tray.menu.labels.label.bottom_right'),
    settings: t('tamagotchi.electron.tray.menu.labels.label.settings'),
    about: t('tamagotchi.electron.tray.menu.labels.label.about'),
    openInlay: t('tamagotchi.electron.tray.menu.labels.label.open_inlay'),
    openWidgets: t('tamagotchi.electron.tray.menu.labels.label.open_widgets'),
    openCaption: t('tamagotchi.electron.tray.menu.labels.label.open_caption'),
    captionOverlay: t('tamagotchi.electron.tray.menu.labels.label.caption_overlay'),
    followWindow: t('tamagotchi.electron.tray.menu.labels.label.follow_window'),
    resetPosition: t('tamagotchi.electron.tray.menu.labels.label.reset_position'),
    devtools: t('tamagotchi.electron.tray.menu.labels.label.devtools'),
    troubleshootBeatSync: t('tamagotchi.electron.tray.menu.labels.label.troubleshoot_beatsync'),
    quit: t('tamagotchi.electron.tray.menu.labels.label.quit'),
  }
}

interface HostTrayLabelsOptions {
  locale: WatchSource<string>
  t: Translate
}

/** Sends translated tray labels to Godot at start and after each locale change. Call it only from the main renderer. */
export function startHostTrayLabels(options: HostTrayLabelsOptions): () => void {
  const host = initializeHostContext()
  const setLabels = defineInvoke(host.context, airiTraySetLabels)

  return watch(options.locale, () => {
    setLabels(createHostTrayLabels(options.t)).catch((error) => {
      console.warn('[host-context] Failed to update the tray labels:', error)
    })
  }, { immediate: true })
}

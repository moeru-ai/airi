import type { AnalyserWorkletParameters, BeatSyncSpectrumScale } from '@proj-airi/stage-shared/beat-sync'

import { DEFAULT_BEAT_SYNC_PARAMETERS } from '@proj-airi/stage-shared/beat-sync'
import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('beat-sync', 'parameters')
defineDeviceSetting('beat-sync', 'spectrum-scale')

export const useSettingsBeatSync = defineStore('settings-beat-sync', () => {
  const parameters = useDeviceSetting<AnalyserWorkletParameters>(
    'beat-sync.parameters',
    { ...DEFAULT_BEAT_SYNC_PARAMETERS },
  )
  const spectrumScale = useDeviceSetting<BeatSyncSpectrumScale>(
    'beat-sync.spectrum-scale',
    'logarithm',
  )

  function resetState() {
    parameters.reset()
    spectrumScale.reset()
  }

  return {
    parameters,
    spectrumScale,
    resetState,
  }
})

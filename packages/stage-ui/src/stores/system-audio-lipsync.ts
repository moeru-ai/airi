import type { Live2DMouth } from '@proj-airi/model-driver-lipsync'

import { errorMessageFrom } from '@moeru/std'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

/** Input settings for Live2D lip sync from system audio. */
export interface SystemAudioLipSyncOptions {
  /**
   * Minimum normalized input level that can drive mouth movement.
   * @default 0.08
   */
  inputVolumeThreshold: number
}

/** One visualization and motion-control sample produced from system audio. */
export interface SystemAudioLipSyncOutput extends Live2DMouth {
  /** Peak frequency-bin amplitude normalized to the range from 0 to 1. */
  inputLevel: number
}

/** Notifications emitted by a platform-specific system audio lipsync driver. */
export interface SystemAudioLipSyncCallbacks {
  onOutput: (output: SystemAudioLipSyncOutput) => void
  onEnded: () => void
}

/**
 * Platform boundary used by the shared Live2D controls.
 * Implementations own capture and audio processing; the store owns only UI state and options.
 */
export interface SystemAudioLipSyncDriver {
  start: (options: SystemAudioLipSyncOptions, callbacks: SystemAudioLipSyncCallbacks) => Promise<void>
  updateOptions: (options: SystemAudioLipSyncOptions) => void
  stop: () => void
  dispose: () => void
}

/** Owns Live2D system audio lipsync configuration and visualization state. */
export const useSystemAudioLipSyncStore = defineStore('system-audio-lipsync', () => {
  let driver: SystemAudioLipSyncDriver | undefined

  const available = shallowRef(false)
  const isActive = shallowRef(false)
  const isRequested = shallowRef(false)
  const isStarting = shallowRef(false)
  const error = shallowRef<string>()
  const inputLevel = shallowRef(0)
  const inputVolumeThreshold = shallowRef(0.08)
  const mouthOpen = shallowRef(0)
  const mouthForm = shallowRef(0)

  function currentOptions(): SystemAudioLipSyncOptions {
    return { inputVolumeThreshold: inputVolumeThreshold.value }
  }

  /** Installs the renderer-specific runtime without placing it in Pinia state. */
  function setDriver(nextDriver: SystemAudioLipSyncDriver): void {
    if (driver === nextDriver)
      return

    if (driver) {
      stop()
      driver.dispose()
    }
    driver = nextDriver
    available.value = true
  }

  /** Removes a renderer-specific runtime if it is still the current owner. */
  function clearDriver(currentDriver: SystemAudioLipSyncDriver): void {
    if (driver !== currentDriver)
      return

    stop()
    driver = undefined
    available.value = false
  }

  /** Starts this Live2D consumer without affecting other system audio consumers. */
  async function start(): Promise<void> {
    if (isRequested.value || isStarting.value)
      return
    if (!driver)
      throw new Error('System audio lipsync is not available in this runtime')

    isStarting.value = true
    error.value = undefined
    try {
      await driver.start(currentOptions(), {
        onOutput(output) {
          inputLevel.value = output.inputLevel
          mouthOpen.value = output.mouthOpen
          mouthForm.value = output.mouthForm
        },
        onEnded() {
          isActive.value = false
          isRequested.value = false
          inputLevel.value = 0
          mouthOpen.value = 0
          mouthForm.value = 0
        },
      })
      isActive.value = true
      isRequested.value = true
    }
    catch (cause) {
      error.value = errorMessageFrom(cause) ?? 'Failed to start system audio input'
      isActive.value = false
      isRequested.value = false
      inputLevel.value = 0
      mouthOpen.value = 0
      mouthForm.value = 0
      throw cause
    }
    finally {
      isStarting.value = false
    }
  }

  /** Stops only the Live2D consumer owned by this store. */
  function stop(): void {
    driver?.stop()
    isActive.value = false
    isRequested.value = false
    inputLevel.value = 0
    mouthOpen.value = 0
    mouthForm.value = 0
  }

  function updateOptions(): void {
    driver?.updateOptions(currentOptions())
  }

  return {
    available,
    isActive,
    isRequested,
    isStarting,
    error,
    inputLevel,
    inputVolumeThreshold,
    mouthOpen,
    mouthForm,
    setDriver,
    clearDriver,
    start,
    stop,
    updateOptions,
  }
})

import type { SystemAudioLipSyncDriver, SystemAudioLipSyncOptions } from '@proj-airi/model-driver-lipsync/system-audio'

import { errorMessageFrom } from '@moeru/std'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

/** Owns Live2D system audio lipsync configuration and visualization state. */
export const useSystemAudioLipSyncStore = defineStore('system-audio-lipsync', () => {
  let driver: SystemAudioLipSyncDriver | undefined
  let generation = 0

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

    const request = ++generation
    isStarting.value = true
    error.value = undefined
    try {
      await driver.start(currentOptions(), {
        onOutput(output) {
          if (request !== generation)
            return
          inputLevel.value = output.inputLevel
          mouthOpen.value = output.mouthOpen
          mouthForm.value = output.mouthForm
        },
        onEnded() {
          if (request === generation)
            stop()
        },
      })
      if (request !== generation)
        return
      isActive.value = true
      isRequested.value = true
    }
    catch (cause) {
      if (request !== generation)
        return
      error.value = errorMessageFrom(cause) ?? 'Failed to start system audio input'
      isActive.value = false
      isRequested.value = false
      inputLevel.value = 0
      mouthOpen.value = 0
      mouthForm.value = 0
      throw cause
    }
    finally {
      if (request === generation)
        isStarting.value = false
    }
  }

  /** Stops only the Live2D consumer owned by this store. */
  function stop(): void {
    generation++
    driver?.stop()
    isStarting.value = false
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

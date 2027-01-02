import type { ElectronWindowLifecycleState } from '../../shared/eventa'

import { defineInvoke } from '@moeru/eventa'
import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { electronDualPathGpuActivityChanged, electronGetWindowLifecycleState, electronWindowLifecycleChanged } from '../../shared/eventa'

export function createDefaultWindowLifecycleState(): ElectronWindowLifecycleState {
  return {
    focused: true,
    minimized: false,
    reason: 'initial',
    updatedAt: 0,
    visible: true,
  }
}

export function shouldPauseStageFromLifecycle(state: ElectronWindowLifecycleState) {
  // When the app window is moved to another virtual desktop on Windows, it may be treated as not visible
  // by the platform even though we still need the stage to keep animating (for window capture usage).
  // Only pause when minimized, and keep running for desktop-switch visibility changes.
  return state.minimized
}

export const useStageWindowLifecycleStore = defineStore('stageWindowLifecycle', () => {
  const windowLifecycle = ref<ElectronWindowLifecycleState>(createDefaultWindowLifecycleState())
  const gpuBackpressurePaused = ref(false)
  const stagePaused = computed(() => shouldPauseStageFromLifecycle(windowLifecycle.value) || gpuBackpressurePaused.value)

  let initialized = false
  let backpressureSafetyTimer: ReturnType<typeof setTimeout> | undefined

  function setGpuBackpressurePaused(busy: boolean) {
    if (backpressureSafetyTimer) {
      clearTimeout(backpressureSafetyTimer)
      backpressureSafetyTimer = undefined
    }
    gpuBackpressurePaused.value = busy
    if (busy) {
      // Safety net so Live2D can never stay permanently paused if a main-process event drops.
      backpressureSafetyTimer = setTimeout(() => {
        gpuBackpressurePaused.value = false
        backpressureSafetyTimer = undefined
      }, 60_000)
    }
  }

  function updateWindowLifecycle(state: ElectronWindowLifecycleState) {
    windowLifecycle.value = { ...state }
  }

  async function initializeWindowLifecycleBridge() {
    if (initialized)
      return

    initialized = true

    const context = getElectronEventaContext()
    context.on(electronWindowLifecycleChanged, (event) => {
      if (!event?.body)
        return
      updateWindowLifecycle(event.body)
    })
    context.on(electronDualPathGpuActivityChanged, (event) => {
      if (!event?.body)
        return
      setGpuBackpressurePaused(Boolean(event.body.busy))
    })

    try {
      const getWindowLifecycleState = defineInvoke(context, electronGetWindowLifecycleState)
      updateWindowLifecycle(await getWindowLifecycleState())
    }
    catch (error) {
      console.warn('[StageWindowLifecycle] Failed to fetch initial window lifecycle state.', error)
    }
  }

  return {
    gpuBackpressurePaused,
    initializeWindowLifecycleBridge,
    setGpuBackpressurePaused,
    stagePaused,
    updateWindowLifecycle,
    windowLifecycle,
  }
})

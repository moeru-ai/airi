import { useDebounceFn } from '@vueuse/core'
import { computed, shallowRef } from 'vue'

export interface SpeechProviderConfigPatchQueueOptions {
  /** @default 1000 */
  debounceMs?: number
  persistPatch: (patch: Record<string, unknown>) => Promise<void>
  onAfterPersist: () => void
  onAfterDrain: () => Promise<void>
  onError: (error: unknown) => void
}

/**
 * Coalesces local form edits into debounced leader patches while reporting
 * whether any field waits in the queue or in flight.
 */
export function useSpeechProviderConfigPatchQueue(options: SpeechProviderConfigPatchQueueOptions) {
  const pendingPatch = shallowRef<Record<string, unknown> | undefined>()
  const inFlightPatch = shallowRef<Record<string, unknown> | undefined>()
  const hasPendingConfigUpdate = computed(() => pendingPatch.value !== undefined || inFlightPatch.value !== undefined)
  let pendingUpdate: Promise<void> | undefined

  function hasUnsavedField(field: string) {
    return (pendingPatch.value !== undefined && Object.hasOwn(pendingPatch.value, field))
      || (inFlightPatch.value !== undefined && Object.hasOwn(inFlightPatch.value, field))
  }

  async function drainQueue() {
    if (pendingUpdate)
      return pendingUpdate

    // One drain owns the RPC at a time. Failed fields return behind newer
    // edits. Each cycle rechecks the queue after validation, so late edits
    // still save.
    pendingUpdate = (async () => {
      for (;;) {
        while (pendingPatch.value) {
          const patch = pendingPatch.value
          pendingPatch.value = undefined
          inFlightPatch.value = patch
          try {
            await options.persistPatch(patch)
          }
          catch (error) {
            pendingPatch.value = Object.assign({}, patch, pendingPatch.value)
            throw error
          }
          finally {
            inFlightPatch.value = undefined
          }
          options.onAfterPersist()
        }

        await options.onAfterDrain()

        if (!pendingPatch.value)
          break
      }
    })()

    try {
      await pendingUpdate
    }
    finally {
      pendingUpdate = undefined
    }
  }

  const debouncedDrain = useDebounceFn(drainQueue, options.debounceMs ?? 1000)

  async function schedulePatch(patch: Record<string, unknown>) {
    // Accumulate only edited fields. Sending every local draft restores stale
    // credentials after another renderer updates the provider snapshot.
    pendingPatch.value = { ...pendingPatch.value, ...patch }
    try {
      await debouncedDrain()
    }
    catch (error) {
      options.onError(error)
    }
  }

  return {
    hasPendingConfigUpdate,
    hasUnsavedField,
    schedulePatch,
  }
}

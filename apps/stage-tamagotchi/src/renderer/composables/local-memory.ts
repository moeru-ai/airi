import type { LocalClient, LocalStatus } from '@proj-airi/stage-shared/memory-policy'

import { defineInvoke } from '@moeru/eventa'
import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useIntervalFn } from '@vueuse/core'
import { onScopeDispose, shallowRef } from 'vue'

import { memoryManagement, memoryPolicy, memoryStatus } from '../../shared/eventa/memory'

export function useLocalMemory(): LocalClient {
  const sessions = useChatSessionStore()
  const context = getElectronEventaContext()
  const read = defineInvoke(context, memoryStatus)
  const write = defineInvoke(context, memoryPolicy)
  const manage = defineInvoke(context, memoryManagement)
  const lifetime = new AbortController()
  const unavailable: LocalStatus = { state: 'unavailable', enabled: false, formation: false, recall: false, generation: '' }
  const status = shallowRef(unavailable)
  let updating = false
  let reading = false
  let serial = 0

  async function refresh() {
    if (reading || updating)
      return
    const attempt = serial
    reading = true
    try {
      const next = await read(sessions.activeSessionId || undefined, { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(1500)]) })
      if (attempt === serial)
        status.value = next
    }
    catch {
      if (attempt === serial)
        status.value = unavailable
    }
    finally {
      reading = false
    }
  }

  useIntervalFn(refresh, 3000, { immediateCallback: true })
  onScopeDispose(() => {
    serial++
    lifetime.abort()
  })

  return {
    status,
    async update(policy) {
      if (updating)
        return
      updating = true
      const attempt = ++serial
      try {
        const next = await write({ generation: status.value.generation, policy }, { signal: lifetime.signal })
        if (attempt === serial)
          status.value = next
      }
      catch {
        if (attempt === serial)
          status.value = unavailable
      }
      finally {
        updating = false
      }
    },
    request(action, signal) {
      return manage({ generation: status.value.generation, action }, {
        signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      })
    },
  }
}

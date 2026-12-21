import type { MemoryEntry } from '../types/memory'

import { errorMessageFrom } from '@moeru/std'
import { defineProfileSetting, getBootProfileId, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { SubnextClient } from '@proj-airi/subnext-runtime/client'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { SUBNEXT_MEMORY_FLAG } from '../libs/feature-flags'
import { useFeatureFlagsStore } from './feature-flags'

defineProfileSetting('subnext-memory', 'enabled', { syncGroup: 'none' })
defineProfileSetting('subnext-memory', 'url', { syncGroup: 'none' })
defineProfileSetting('subnext-memory', 'token', { syncGroup: 'none', secret: true })

/**
 * Device-local configuration and one authenticated connection for this window's profile.
 * Rollout revocation, configuration changes, and disposal close the connection. Disabled clients make no service request.
 * Native errors remain visible. A selected native backend never silently switches to lexical recall.
 */
export const useSubnextMemoryStore = defineStore('subnext-memory', () => {
  const enabled = useProfileSetting('subnext-memory.enabled', false)
  const url = useProfileSetting('subnext-memory.url', 'ws://127.0.0.1:4467')
  const token = useProfileSetting('subnext-memory.token', '')
  const flags = useFeatureFlagsStore()
  const active = computed(() => enabled.value && flags.isEnabled(SUBNEXT_MEMORY_FLAG.key))
  const status = ref<'idle' | 'connecting' | 'ready' | 'error'>('idle')
  const error = ref('')
  let client: SubnextClient | undefined
  let generation = 0

  function disconnect() {
    generation++
    client?.dispose()
    client = undefined
    status.value = 'idle'
    error.value = ''
  }
  watch([active, url, token], disconnect, { flush: 'sync' })
  onScopeDispose(disconnect)

  async function request<T>(run: (connection: SubnextClient) => Promise<T>) {
    if (!active.value)
      throw new Error('Subnext memory is disabled.')
    const current = generation
    status.value = 'connecting'
    error.value = ''
    try {
      if (!token.value.trim())
        throw new Error('Set the memory service token before connecting.')
      client ??= new SubnextClient({ url: url.value, token: token.value, profileId: getBootProfileId() })
      const result = await run(client)
      if (generation !== current)
        throw new Error('Memory configuration changed during the request.')
      status.value = 'ready'
      return result
    }
    catch (cause) {
      if (generation === current) {
        // Invalidate every request on this failed connection before a later request creates its replacement.
        generation++
        client?.dispose()
        client = undefined
        status.value = 'error'
        error.value = errorMessageFrom(cause) ?? 'Memory service request failed.'
      }
      throw cause
    }
  }

  function checkConnection() {
    disconnect()
    return request(connection => connection.ready())
  }

  function synchronize(entries: MemoryEntry[]) {
    return request(connection => connection.synchronize(entries.map(entry => ({
      id: entry.id,
      scope: entry.persona || null,
      summary: entry.description,
      text: entry.body,
    }))))
  }

  function recall(query: string, persona: string, budget: { budgetTokens: number, budgetBytes: number }) {
    const normalizedPersona = persona.trim() || null
    return request(connection => connection.recall({
      persona: normalizedPersona,
      query,
      budgetTokens: budget.budgetTokens,
      budgetBytes: budget.budgetBytes,
    }))
  }

  function explain(nodeId: string, persona: string, scope: 'own' | 'general') {
    const normalizedPersona = persona.trim() || null
    if (scope === 'own') {
      if (!normalizedPersona)
        return Promise.reject(new Error('Own-scope explanations require a character persona.'))
      return request(connection => connection.explain({ nodeId, persona: normalizedPersona, scope }))
    }
    return request(connection => connection.explain({ nodeId, persona: normalizedPersona, scope }))
  }

  function resetState() {
    disconnect()
    enabled.reset()
    url.reset()
    token.reset()
  }

  return { enabled, url, token, active, status, error, checkConnection, synchronize, recall, explain, resetState }
})

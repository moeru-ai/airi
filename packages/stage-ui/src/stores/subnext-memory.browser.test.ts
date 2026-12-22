import { createPinia, disposePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { useSubnextMemoryStore } from './subnext-memory'

describe('subnext memory rollout boundary', () => {
  it('refuses a configured native connection without rollout access', async () => {
    const pinia = createPinia()
    try {
      const runtime = useSubnextMemoryStore(pinia)
      runtime.enabled = true
      runtime.url = 'wss://example.com/memory'
      runtime.token = 'example-service-token-for-memory-tests-only'

      expect(runtime.active).toBe(false)
      await expect(runtime.checkConnection()).rejects.toThrow('Subnext memory is disabled')
      expect(runtime.status).toBe('idle')
      runtime.resetState()
      expect(runtime.token).toBe('')
    }
    finally {
      disposePinia(pinia)
    }
  })
})

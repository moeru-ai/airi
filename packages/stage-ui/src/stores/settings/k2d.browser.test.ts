import { modelScopedStorageKey, setActiveDisplayModelForSettings } from '@proj-airi/stage-shared/composables'
import { resolveSettings } from '@proj-airi/stage-ui-k2d/settings'
import { createPinia, disposePinia } from 'pinia'
import { expect, it } from 'vitest'

import { useSettingsK2D } from './k2d'

it('isolates model overrides across switches, incoming writes and reset', async () => {
  const pinia = createPinia()
  const first = 'k2d-test-first'
  const second = 'k2d-test-second'
  const key = (id: string) => modelScopedStorageKey(id, 'settings/k2d/controls')
  const defaults = resolveSettings({}, { strength: 10, softness: 3 })
  try {
    setActiveDisplayModelForSettings('k2d', first)
    const store = useSettingsK2D(pinia)
    store.set('shadow', 5, defaults)
    store.set('zoom', 1.75, defaults)
    store.set('x', 0.1, defaults)
    await Promise.resolve()
    expect(JSON.parse(localStorage.getItem(key(first)) ?? '{}')).toEqual({ shadow: 5, x: 0.1 })
    store.set('x', -0.3, defaults)
    setActiveDisplayModelForSettings('k2d', second)
    await Promise.resolve()
    expect(store.current).toEqual({ zoom: 1 })
    store.set('hair', 0.2, defaults)
    await Promise.resolve()
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: key(first), newValue: '{"hair":1.8}' }))
    expect(store.current.hair).toBe(0.2)
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: key(second), newValue: '{"hair":0.8}' }))
    expect(store.current.hair).toBe(0.8)
    store.resetState()
    expect(store.current).toEqual({ zoom: 1 })
    setActiveDisplayModelForSettings('k2d', first)
    expect(store.current).toEqual({ zoom: 1.75, shadow: 5, x: 0.1 })
    store.set('shadow', 10, defaults)
    await Promise.resolve()
    expect(store.current.shadow).toBeUndefined()
  }
  finally {
    disposePinia(pinia)
    setActiveDisplayModelForSettings('k2d', '')
    for (const id of [first, second]) {
      localStorage.removeItem(key(id))
      localStorage.removeItem(modelScopedStorageKey(id, 'settings/k2d/zoom'))
    }
  }
})

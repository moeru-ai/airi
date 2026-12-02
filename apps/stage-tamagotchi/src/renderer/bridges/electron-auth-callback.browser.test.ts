import { createContext, defineInvokeHandler } from '@moeru/eventa'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { electronAuthGetStatus, electronAuthStatus } from '../../shared/eventa'
import { useAuthStatusStore } from '../stores/auth-status'
import { initializeElectronAuthCallbackBridge } from './electron-auth-callback'

const boundary = vi.hoisted(() => ({
  context: undefined as ReturnType<typeof createContext<unknown, { raw?: unknown }>> | undefined,
}))
vi.mock('@proj-airi/electron-vueuse', () => ({ getElectronEventaContext: () => boundary.context }))

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  boundary.context = createContext<unknown, { raw?: unknown }>()
  defineInvokeHandler(boundary.context, electronAuthGetStatus, () => undefined)
})
afterEach(() => {
  disposePinia(pinia)
  localStorage.clear()
})

describe('electron auth status bridge', () => {
  it('receives credential-free feedback from main without mutating auth store directly', () => {
    initializeElectronAuthCallbackBridge()
    boundary.context!.emit(electronAuthStatus, { attemptId: 'attempt-1', state: 'waiting' })
    expect(useAuthStatusStore().status).toEqual({ attemptId: 'attempt-1', state: 'waiting' })
    expect(useAuthStore().isAuthenticated).toBe(false)
  })

  it('hydrates initial status from main when no live event arrived yet', async () => {
    defineInvokeHandler(boundary.context!, electronAuthGetStatus, () => ({
      attemptId: 'attempt-2',
      state: 'confirming',
    }))
    initializeElectronAuthCallbackBridge()
    await expect.poll(() => useAuthStatusStore().status).toEqual({
      attemptId: 'attempt-2',
      state: 'confirming',
    })
  })
})

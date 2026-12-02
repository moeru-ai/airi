import { createContext, defineInvokeHandler } from '@moeru/eventa'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { electronAuthCallbackError, electronAuthGetStatus, electronAuthStatus } from '../../shared/eventa'
import { useAuthStatusStore } from '../stores/auth-status'
import { initializeElectronAuthCallbackBridge } from './electron-auth-callback'

const boundary = vi.hoisted(() => ({
  context: undefined as ReturnType<typeof createContext<unknown, { raw?: unknown }>> | undefined,
  initialStatus: undefined as { attemptId: string, state: 'waiting' | 'confirming' | 'success' | 'error', error?: string } | undefined,
  toastError: vi.fn(),
}))
vi.mock('@proj-airi/electron-vueuse', () => ({ getElectronEventaContext: () => boundary.context }))
vi.mock('vue-sonner', () => ({ toast: { error: boundary.toastError } }))

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  boundary.context = createContext<unknown, { raw?: unknown }>()
  boundary.initialStatus = undefined
  boundary.toastError.mockReset()
  defineInvokeHandler(boundary.context, electronAuthGetStatus, () => boundary.initialStatus)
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
    boundary.initialStatus = {
      attemptId: 'attempt-2',
      state: 'confirming',
    }
    initializeElectronAuthCallbackBridge()
    await expect.poll(() => useAuthStatusStore().status).toEqual({
      attemptId: 'attempt-2',
      state: 'confirming',
    })
  })

  it('shows one error toast when status and callback error arrive for the same failure', () => {
    initializeElectronAuthCallbackBridge()
    boundary.context!.emit(electronAuthStatus, {
      attemptId: 'attempt-3',
      state: 'error',
      error: 'Sign-in failed',
    })
    boundary.context!.emit(electronAuthCallbackError, {
      error: 'Sign-in failed',
    })
    expect(useAuthStatusStore().status).toEqual({
      attemptId: 'attempt-3',
      state: 'error',
      error: 'Sign-in failed',
    })
    expect(boundary.toastError).toHaveBeenCalledTimes(1)
    expect(boundary.toastError).toHaveBeenCalledWith('Sign-in failed')
  })
})

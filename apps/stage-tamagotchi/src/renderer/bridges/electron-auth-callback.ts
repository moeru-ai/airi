import { defineInvoke } from '@moeru/eventa'
import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { toast } from 'vue-sonner'

import {
  electronAuthCallbackError,
  electronAuthGetStatus,
  electronAuthStatus,
} from '../../shared/eventa'
import { useAuthStatusStore } from '../stores/auth-status'

/**
 * Registers credential-free sign-in status and error listeners for this renderer window.
 *
 * OIDC token exchange and session confirmation run inside the Electron main process.
 * Renderers receive only status events and read-only auth snapshots.
 */
export function initializeElectronAuthCallbackBridge() {
  const context = getElectronEventaContext()
  const feedback = useAuthStatusStore()

  context.on(electronAuthStatus, (event) => {
    if (!event.body)
      return
    feedback.status = event.body
  })

  // Subscribe first so initial hydration cannot replace a newer live event.
  void defineInvoke(context, electronAuthGetStatus)().then((status) => {
    if (!feedback.status)
      feedback.status = status
  }).catch(() => {})

  // Main emits callback errors only to the initiating window, which prevents duplicate toasts.
  context.on(electronAuthCallbackError, (event) => {
    if (event.body)
      toast.error(event.body.error)
  })
}

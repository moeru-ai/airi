import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { storeToRefs } from 'pinia'
import { onScopeDispose, readonly, ref, watch } from 'vue'

import { electronAuthCallbackError, electronAuthStartLogin, electronAuthStatus } from '../../../../shared/eventa'

/**
 * Owns the sign-in trigger of the main window for the app menu and cross-surface login requests.
 *
 * `signingIn` stays active until main emits a terminal status, an error, or an authenticated snapshot.
 */
export function useControlsIslandSignIn() {
  const context = useElectronEventaContext()
  const { trackControlsIslandAction } = useAnalytics()
  const startSigningIn = useElectronEventaInvoke(electronAuthStartLogin)
  const authStore = useAuthStore()
  const { isAuthenticated, needsLogin } = storeToRefs(authStore)
  const signingIn = ref(false)

  function signIn() {
    signingIn.value = true
    trackControlsIslandAction({ action: 'sign_in' })
    startSigningIn()
  }

  const stopError = context.value.on(electronAuthCallbackError, () => {
    signingIn.value = false
  })
  const stopStatus = context.value.on(electronAuthStatus, (event) => {
    if (event.body?.state === 'success' || event.body?.state === 'error')
      signingIn.value = false
  })
  onScopeDispose(() => {
    stopError()
    stopStatus()
  })
  watch(isAuthenticated, (authenticated) => {
    if (authenticated)
      signingIn.value = false
  })
  // Another surface can ask for a sign-in, for example a chat that needs the official provider.
  watch(needsLogin, async (requested) => {
    if (requested && !isAuthenticated.value && await authStore.consumeLoginRequest())
      signIn()
  }, { immediate: true })

  return { signingIn: readonly(signingIn), signIn }
}

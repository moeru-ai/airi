import { errorMessageFrom } from '@moeru/std'
import { getElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { onScopeDispose, readonly, shallowRef } from 'vue'

import { electronVoiceHostChatSession, electronVoiceHostChatSessionChanged } from '../../shared/eventa'

/**
 * The session that the visible chat shows, or `undefined` while no chat shows.
 *
 * Each window keeps its own active session, so the stage window cannot read the one of a chat window. The main process
 * tracks the chat windows, and sends this session only to the stage window, which owns the voice host.
 */
export function useShownChatSession() {
  const sessionId = shallowRef<string>()
  let changed = false
  onScopeDispose(getElectronEventaContext().on(electronVoiceHostChatSessionChanged, ({ body }) => {
    changed = true
    sessionId.value = body || undefined
  }))

  // A chat can show before this page loads. A change that arrives first is newer than the answer.
  useElectronEventaInvoke(electronVoiceHostChatSession)()
    .then((shown) => {
      if (!changed)
        sessionId.value = shown || undefined
    })
    .catch(error => console.error('[voice host] Failed to read the shown chat session:', errorMessageFrom(error)))

  return readonly(sessionId)
}

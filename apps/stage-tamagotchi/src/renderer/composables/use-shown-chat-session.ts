import { getSpeechBusContext } from '@proj-airi/stage-ui/services/speech/bus'
import { useDocumentVisibility, useEventListener } from '@vueuse/core'
import { nanoid } from 'nanoid/non-secure'
import { onScopeDispose, watch } from 'vue'

import { shownChatSessionChanged, shownChatSessionRequest } from '../../shared/eventa'

/** A report lasts this long after each renewal. A destroyed window sends no last report, so its report ends by itself. */
export const SHOWN_CHAT_SESSION_LEASE_MS = 3000
/** A shown chat renews its report this often, so two renewals can fail before the report ends. */
const SHOWN_CHAT_SESSION_RENEW_MS = 1000

/**
 * Reports the chat session that this window shows, so the stage window can record Push to Talk for it.
 *
 * Each window selects its own session, so the stage window cannot read the session of a chat window.
 * `sessionId` returns an empty string while the host does not show its chat, for example a hidden fullscreen panel.
 * A hidden window, for example a folded floating chat, also reports no session.
 * Scope disposal and page unload end the report. Without them, the report ends when its lease runs out.
 */
export function useShownChatSessionReport(sessionId: () => string) {
  const bus = getSpeechBusContext()
  const visibility = useDocumentVisibility()
  const originId = nanoid()
  const shownSessionId = () => visibility.value === 'visible' ? sessionId() : ''

  function publish(value: string) {
    bus.emit(shownChatSessionChanged, { originId, sessionId: value, until: value ? Date.now() + SHOWN_CHAT_SESSION_LEASE_MS : 0 })
  }

  watch(shownSessionId, publish, { immediate: true })
  const renewal = setInterval(() => {
    const value = shownSessionId()
    if (value)
      publish(value)
  }, SHOWN_CHAT_SESSION_RENEW_MS)
  const stopRequest = bus.on(shownChatSessionRequest, () => publish(shownSessionId()))
  useEventListener(window, 'pagehide', () => publish(''))
  onScopeDispose(() => {
    clearInterval(renewal)
    stopRequest()
    publish('')
  })
}

/**
 * Follows the chat sessions that the windows report. Call it once in the stage window, which owns the voice host.
 *
 * It asks the chat windows that opened before this window loaded to report again.
 *
 * Returns:
 * - A function that returns the session of the chat whose report changed last, or `undefined` while no report holds.
 *   A renewal keeps the place of its report. Call it when a hold starts.
 */
export function useShownChatSession() {
  const bus = getSpeechBusContext()
  /** The reports that hold, by window, in the order that their sessions changed, the newest last. */
  const reports = new Map<string, { sessionId: string, until: number }>()

  const stop = bus.on(shownChatSessionChanged, ({ body }) => {
    if (!body)
      return

    const current = reports.get(body.originId)
    const holds = body.sessionId !== '' && body.until > Date.now()
    if (holds && current?.sessionId === body.sessionId) {
      current.until = body.until
      return
    }

    reports.delete(body.originId)
    if (holds)
      reports.set(body.originId, { sessionId: body.sessionId, until: body.until })
  })
  bus.emit(shownChatSessionRequest, undefined)
  onScopeDispose(() => {
    stop()
    reports.clear()
  })

  return () => {
    const now = Date.now()
    let latest: string | undefined
    for (const [originId, report] of reports) {
      if (report.until <= now)
        reports.delete(originId)
      else
        latest = report.sessionId
    }
    return latest
  }
}

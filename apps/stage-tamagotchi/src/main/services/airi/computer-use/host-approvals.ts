import type { WebContents } from 'electron'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../../../shared/eventa/terminal-approval'
import type { I18n } from '../../../libs/i18n'
import type { PendingActionManager } from './action-manager'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { BrowserWindow, ipcMain, Notification } from 'electron'

import * as v from 'valibot'

import { hostApprovalDecide, hostApprovalList, hostApprovalPresented, hostApprovalReveal, hostApprovalSettled, hostScriptCallStarted } from '../../../../shared/eventa/terminal-approval'
import { showNotification } from '../../../libs/electron/notification'
import { createWindowBroadcast } from '../../../libs/electron/window-broadcast'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { ChatSurfaces } from './chat-surfaces'

const decisionSchema = v.strictObject({ actionId: v.string(), approved: v.boolean() })

/**
 * The actions that wait for the owner. The chat shows each one as an approval card under its tool call, and the owner
 * decides there. When no chat window has focus, a system notification brings the chat back to the card.
 *
 * The action manager keeps all authority and settlement state. This only carries the waiting actions to the chat
 * windows and the decisions back.
 */
export function setupHostApprovals(params: {
  actions: PendingActionManager
  i18n: I18n
  getRuntime: () => WebContents | undefined
  isChatWindow: (window: BrowserWindow) => boolean
  openChat: () => Promise<void> | void
}) {
  const log = useLogg('main/host-approvals').useGlobalConfig()
  const { context } = createContext(ipcMain)
  const waiting = new Map<string, { view: TerminalApprovalView, decide: (approved: boolean) => boolean }>()

  const surfaces = new ChatSurfaces(params)
  const broadcast = createWindowBroadcast(error => log.withError(error).warn('Failed to publish a host approval'))

  defineInvokeHandler(context, hostApprovalList, (_, options) => surfaces.admits(requireMainFrameSender(options)) ? [...waiting.values()].map(entry => entry.view) : [])
  defineInvokeHandler(context, hostApprovalDecide, (input, options) => {
    if (!surfaces.admits(requireMainFrameSender(options)))
      return false
    const { actionId, approved } = v.parse(decisionSchema, input)
    return waiting.get(actionId)?.decide(approved) ?? false
  })

  /** Asks the owner by a system notification when no chat window has focus. A click opens the chat at the card. */
  function notifyAway(view: TerminalApprovalView): Notification | undefined {
    const focused = BrowserWindow.getFocusedWindow()
    if ((focused && params.isChatWindow(focused)) || !Notification.isSupported())
      return undefined
    const { t } = params.i18n
    // A command can hold a secret, and a notification can show on a locked screen, so it names only the kind of action.
    // It stays until the action stops waiting. Electron applies `timeoutType` on Linux and Windows only.
    const title = view.kind === 'terminal' ? t('tamagotchi.electron.notifications.approval.command') : t('tamagotchi.electron.notifications.approval.computer-use')
    return showNotification({ title, timeoutType: 'never' }, () => {
      if (!waiting.has(view.actionId))
        return
      void Promise.resolve(params.openChat()).then(() => {
        if (waiting.has(view.actionId))
          broadcast(surfaces.windows(), hostApprovalReveal, { actionId: view.actionId })
      }).catch(error => log.withError(error).warn('Failed to open the chat from an approval notification'))
    })
  }

  /**
   * Waits for the owner to decide on one action. Resolves `false` when the action stops waiting first: on `signal`, at
   * `expiresAt`, or on a decision that `isPending` no longer allows.
   */
  function ask(view: TerminalApprovalView, { isPending = () => true, signal, expiresAt }: { isPending?: () => boolean, signal?: AbortSignal, expiresAt?: number } = {}): Promise<boolean> {
    if (signal?.aborted)
      return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let finished = false
      let expiry: ReturnType<typeof setTimeout> | undefined
      let notification: Notification | undefined
      let abort = () => {}
      const finish = (outcome: HostApprovalOutcome) => {
        if (finished)
          return
        finished = true
        clearTimeout(expiry)
        signal?.removeEventListener('abort', abort)
        waiting.delete(view.actionId)
        notification?.close()
        broadcast(surfaces.windows(), hostApprovalSettled, { actionId: view.actionId, outcome })
        resolve(outcome === 'approved')
      }
      abort = () => finish('closed')
      signal?.addEventListener('abort', abort, { once: true })
      // The card closes at the expiry. Main checks the action again before it runs.
      if (expiresAt !== undefined)
        expiry = setTimeout(finish, Math.max(0, expiresAt - Date.now()), 'closed')
      waiting.set(view.actionId, {
        view,
        decide: (approved) => {
          const pending = isPending()
          finish(!pending ? 'closed' : approved ? 'approved' : 'rejected')
          return pending
        },
      })
      broadcast(surfaces.windows(), hostApprovalPresented, view)
      notification = notifyAway(view)
    })
  }

  async function present(actionId: string): Promise<boolean> {
    const action = params.actions.get(actionId)
    if (!action?.terminal || action.status !== 'pending')
      return false
    const { requestId } = action.terminal.snapshot
    const request = params.actions.validateRequest(requestId, action.attribution, { allowClosed: true })
    const view: TerminalApprovalView = { kind: 'terminal', actionId, expiresAt: action.expiresAt, serverName: action.terminal.serverName, snapshot: action.terminal.snapshot, submission: { sessionId: request.sessionId, turnId: request.turnId, text: request.text, senderWebContentsId: request.senderWebContentsId, ...(request.origin ? { origin: request.origin } : {}) } }
    return await ask(view, { isPending: () => params.actions.get(actionId)?.status === 'pending', signal: params.actions.requestSignal(requestId, action.attribution), ...(Number.isFinite(action.expiresAt) ? { expiresAt: action.expiresAt } : {}) })
  }

  /** Tells the windows that a command of a card script starts to run. */
  function started(turnId: string) {
    broadcast(surfaces.windows(), hostScriptCallStarted, { turnId })
  }

  return { present, ask, started }
}

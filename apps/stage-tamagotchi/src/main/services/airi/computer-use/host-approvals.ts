import type { Eventa } from '@moeru/eventa'
import type { WebContents } from 'electron'

import type { ApprovalPrompt, HostApprovalOutcome, TerminalApprovalView } from '../../../../shared/eventa/terminal-approval'
import type { I18n } from '../../../libs/i18n'
import type { PendingActionManager } from './action-manager'

import { randomUUID } from 'node:crypto'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { BrowserWindow, ipcMain, Notification } from 'electron'

import * as v from 'valibot'

import { hostApprovalDecide, hostApprovalList, hostApprovalPresented, hostApprovalReveal, hostApprovalSettled } from '../../../../shared/eventa/terminal-approval'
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
  const waiting = new Map<string, { view: TerminalApprovalView, decide: (approved: boolean) => void }>()

  const surfaces = new ChatSurfaces(params)
  const broadcast = createWindowBroadcast(error => log.withError(error).warn('Failed to publish a host approval'))
  const publish = <T>(event: Eventa<T>, body: T) => broadcast(surfaces.windows(), event, body)

  defineInvokeHandler(context, hostApprovalList, (_, options) => surfaces.admits(requireMainFrameSender(options)) ? [...waiting.values()].map(entry => entry.view) : [])
  defineInvokeHandler(context, hostApprovalDecide, (input, options) => {
    if (!surfaces.admits(requireMainFrameSender(options)))
      return false
    const { actionId, approved } = v.parse(decisionSchema, input)
    const entry = waiting.get(actionId)
    if (!entry)
      return false
    entry.decide(approved)
    return true
  })

  /** Asks the owner by a system notification when no chat window has focus. A click opens the chat at the card. */
  function notifyAway(view: TerminalApprovalView): Notification | undefined {
    const focused = BrowserWindow.getFocusedWindow()
    if ((focused && params.isChatWindow(focused)) || !Notification.isSupported())
      return undefined
    const { t } = params.i18n
    // The notification stays until the owner answers or the action stops waiting. Electron applies `timeoutType` on
    // Linux and Windows only.
    const content = view.kind === 'terminal'
      ? { title: t('tamagotchi.electron.notifications.approval.command'), body: view.snapshot.command }
      : { title: t('tamagotchi.electron.notifications.approval.computer-use'), body: view.summary }
    return showNotification({ ...content, timeoutType: 'never' }, () => {
      if (!waiting.has(view.actionId))
        return
      void Promise.resolve(params.openChat()).then(() => {
        if (waiting.has(view.actionId))
          publish(hostApprovalReveal, { actionId: view.actionId })
      }).catch(error => log.withError(error).warn('Failed to open the chat from an approval notification'))
    })
  }

  /**
   * Waits for the owner to decide on one action. Resolves `false` when the action stops waiting first: on `signal`, at
   * `expiresAt`, or on a decision that `isPending` no longer allows.
   */
  function wait(view: TerminalApprovalView, isPending: () => boolean, signal?: AbortSignal, expiresAt?: number): Promise<boolean> {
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
        publish(hostApprovalSettled, { actionId: view.actionId, outcome })
        resolve(outcome === 'approved')
      }
      abort = () => finish('closed')
      signal?.addEventListener('abort', abort, { once: true })
      // The card closes at the expiry. Main checks the action again before it runs.
      if (expiresAt !== undefined)
        expiry = setTimeout(finish, Math.max(0, expiresAt - Date.now()), 'closed')
      waiting.set(view.actionId, { view, decide: approved => finish(!isPending() ? 'closed' : approved ? 'approved' : 'rejected') })
      publish(hostApprovalPresented, view)
      notification = notifyAway(view)
    })
  }

  /** A prepared Terminal command. It waits until the owner decides, its turn stops, or it expires. */
  async function present(actionId: string): Promise<boolean> {
    const action = params.actions.get(actionId)
    if (!action?.terminal || action.status !== 'pending')
      return false
    const { requestId } = action.terminal.snapshot
    const request = params.actions.validateRequest(requestId, action.attribution, { allowClosed: true })
    const view: TerminalApprovalView = { kind: 'terminal', actionId, expiresAt: action.expiresAt, serverName: action.terminal.serverName, snapshot: action.terminal.snapshot, submission: { sessionId: request.sessionId, turnId: request.turnId, text: request.text, senderWebContentsId: request.senderWebContentsId } }
    return await wait(view, () => params.actions.get(actionId)?.status === 'pending', params.actions.requestSignal(requestId, action.attribution), action.expiresAt)
  }

  /** A Computer Use action. It waits until the owner decides, or until `signal` stops it. */
  async function confirm(request: ApprovalPrompt, signal?: AbortSignal): Promise<boolean> {
    const view: TerminalApprovalView = { kind: 'confirmation', actionId: randomUUID(), ...request }
    return await wait(view, () => true, signal)
  }

  return { present, confirm }
}

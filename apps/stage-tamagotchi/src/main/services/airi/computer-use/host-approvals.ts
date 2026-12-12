import type { Eventa } from '@moeru/eventa'
import type { WebContents } from 'electron'

import type { ApprovalPrompt, HostApprovalOutcome, TerminalApprovalView } from '../../../../shared/eventa/terminal-approval'
import type { I18n } from '../../../libs/i18n'
import type { PendingActionManager } from './action-manager'

import { randomUUID } from 'node:crypto'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { clearClockInterval, setClockInterval } from '@moeru/std'
import { BrowserWindow, ipcMain, Notification } from 'electron'

import * as v from 'valibot'

import { hostApprovalDecide, hostApprovalList, hostApprovalPresented, hostApprovalReveal, hostApprovalSettled } from '../../../../shared/eventa/terminal-approval'
import { requireMainFrameSender } from '../../../libs/electron/window-context'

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

  // NOTICE:
  // An unbound Eventa main context sends only to the sender of an incoming call.
  // A waiting action has no call sender, so each chat window needs a bound context.
  // Source: @moeru/eventa/adapters/electron/main createContext, and sherpaw-model-assets.ts.
  // Remove when Eventa supports broadcasts from an unbound main context.
  const windowContexts = new WeakMap<BrowserWindow, ReturnType<typeof createContext>>()
  function chatWindows() {
    const runtime = params.getRuntime()
    return BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && (params.isChatWindow(window) || window.webContents === runtime))
  }
  function publish<T>(event: Eventa<T>, body: T) {
    for (const window of chatWindows()) {
      let target = windowContexts.get(window)
      if (!target) {
        target = createContext(ipcMain, window, { onlySameWindow: true })
        windowContexts.set(window, target)
      }
      void target.context.emit(event, body).catch(error => log.withError(error).warn('Failed to publish a host approval'))
    }
  }

  function fromChat(sender: WebContents) {
    const window = BrowserWindow.fromWebContents(sender)
    return Boolean(window && !window.isDestroyed() && (params.isChatWindow(window) || sender === params.getRuntime()))
  }

  defineInvokeHandler(context, hostApprovalList, (_, options) => fromChat(requireMainFrameSender(options)) ? [...waiting.values()].map(entry => entry.view) : [])
  defineInvokeHandler(context, hostApprovalDecide, (input, options) => {
    if (!fromChat(requireMainFrameSender(options)))
      return false
    const { actionId, approved } = v.parse(decisionSchema, input)
    const entry = waiting.get(actionId)
    if (!entry)
      return false
    entry.decide(approved)
    return true
  })

  // NOTICE:
  // Electron can collect a `Notification` once the constructor scope returns, and its `click` handler never runs.
  // Hold each notification until it is clicked, closed, or failed. An action that stops waiting closes its notification.
  // Source: apps/stage-tamagotchi/src/main/windows/spotlight/index.ts.
  // Remove when Electron keeps a shown notification alive by itself.
  const notifications = new Set<Notification>()
  /** Shows a notification when no chat window has focus. Returns it, so the action closes it when it stops waiting. */
  function notifyAway(view: TerminalApprovalView): Notification | undefined {
    const focused = BrowserWindow.getFocusedWindow()
    if ((focused && params.isChatWindow(focused)) || !Notification.isSupported())
      return undefined
    const { t } = params.i18n
    // The notification stays until the owner answers or the action stops waiting. Electron applies `timeoutType` on
    // Linux and Windows only.
    const notification = new Notification(view.kind === 'terminal'
      ? { title: t('tamagotchi.electron.notifications.approval.command'), body: view.snapshot.command, timeoutType: 'never' }
      : { title: t('tamagotchi.electron.notifications.approval.computer-use'), body: view.summary, timeoutType: 'never' })
    notifications.add(notification)
    const release = () => notifications.delete(notification)
    notification.once('close', release)
    notification.once('failed', release)
    notification.once('click', () => {
      release()
      if (!waiting.has(view.actionId))
        return
      void Promise.resolve(params.openChat()).then(() => {
        if (waiting.has(view.actionId))
          publish(hostApprovalReveal, { actionId: view.actionId })
      }).catch(error => log.withError(error).warn('Failed to open the chat from an approval notification'))
    })
    notification.show()
    return notification
  }

  /** Waits for the owner to decide on one action. Resolves `false` when the action stops waiting first. */
  function wait(view: TerminalApprovalView, isPending: () => boolean, expiresAt: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted)
      return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let finished = false
      let timerId: number | undefined
      let notification: Notification | undefined
      let abort = () => {}
      const finish = (outcome: HostApprovalOutcome) => {
        if (finished)
          return
        finished = true
        if (timerId !== undefined)
          clearClockInterval(timerId)
        signal?.removeEventListener('abort', abort)
        waiting.delete(view.actionId)
        notification?.close()
        publish(hostApprovalSettled, { actionId: view.actionId, outcome })
        resolve(outcome === 'approved')
      }
      abort = () => finish('closed')
      signal?.addEventListener('abort', abort, { once: true })
      waiting.set(view.actionId, { view, decide: approved => finish(!isPending() ? 'closed' : approved ? 'approved' : 'rejected') })
      // This timer only closes a stale card. Main revalidates the action at the execution boundary.
      timerId = setClockInterval(() => {
        if (!isPending() || Date.now() >= expiresAt)
          finish('closed')
      }, 100)
      publish(hostApprovalPresented, view)
      notification = notifyAway(view)
    })
  }

  /** A prepared Terminal command. */
  async function present(actionId: string): Promise<boolean> {
    const action = params.actions.get(actionId)
    if (!action?.terminal || action.status !== 'pending')
      return false
    const request = params.actions.validateRequest(action.terminal.snapshot.requestId, action.attribution, { allowClosed: true })
    const view: TerminalApprovalView = { kind: 'terminal', actionId, expiresAt: action.expiresAt, serverName: action.terminal.serverName, snapshot: action.terminal.snapshot, submission: { sessionId: request.sessionId, turnId: request.turnId, text: request.text, senderWebContentsId: request.senderWebContentsId } }
    return await wait(view, () => params.actions.get(actionId)?.status === 'pending', action.expiresAt)
  }

  /** A Computer Use action. It waits until the owner decides, or until `signal` stops it. */
  async function confirm(request: ApprovalPrompt, signal?: AbortSignal): Promise<boolean> {
    const view: TerminalApprovalView = { kind: 'confirmation', actionId: randomUUID(), ...request }
    return await wait(view, () => true, Number.POSITIVE_INFINITY, signal)
  }

  return { present, confirm }
}

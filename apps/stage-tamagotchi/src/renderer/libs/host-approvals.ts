import type { EventaContext } from '@moeru/eventa'
import type { ApprovalRequest } from '@proj-airi/stage-ui/tools/approval'
import type { ChatHistoryItem, StreamingAssistantMessage } from '@proj-airi/stage-ui/types/chat'
import type { InjectionKey } from 'vue'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { decideApproval, releaseApproval, requestApproval } from '@proj-airi/stage-ui/tools/approval'
import { nextTick, shallowReactive } from 'vue'

import { hostApprovalPresented, hostApprovalReveal, hostApprovalSettled } from '../../shared/eventa/terminal-approval'

const KEY = 'tamagotchi.stage.chat-window.computer-tools'

/** One action that waits, or waited, for the owner in this window. */
export interface HostApproval {
  view: TerminalApprovalView
  /** The id of its approval card. */
  cardId: string
  toolCallId?: string
  settled: boolean
}

/** What the card of a prepared command shows. The card translates the labels, so it follows the language of the app. */
function commandRequest(view: Extract<TerminalApprovalView, { kind: 'terminal' }>): ApprovalRequest {
  const { snapshot } = view
  return {
    kind: 'host-terminal',
    labels: { titleKey: `${KEY}.approval-card-command-title`, approveKey: `${KEY}.approval-card-command-allow`, rejectKey: `${KEY}.approval-card-command-reject` },
    units: [{
      rows: [
        { inset: true, text: snapshot.command, meta: [snapshot.effectiveCwd, snapshot.shell] },
        {
          fields: [
            { label: { textKey: `${KEY}.approval-card-field-directory-source` }, value: { textKey: snapshot.cwdSource === 'argument' ? `${KEY}.approval-card-cwd-argument` : `${KEY}.approval-card-cwd-runner-state` } },
            { label: { textKey: `${KEY}.approval-card-field-executor` }, value: `${view.serverName} · ${snapshot.executorPlatform} · PID ${snapshot.executorPid}` },
            { label: { textKey: `${KEY}.approval-card-field-expires` }, value: { time: view.expiresAt } },
            { label: { textKey: `${KEY}.approval-card-field-arguments` }, value: JSON.stringify(snapshot.argv) },
            ...(view.submission.turnId ? [{ label: { textKey: `${KEY}.approval-card-field-turn` }, value: view.submission.turnId }] : []),
            { label: { textKey: `${KEY}.approval-card-field-call` }, value: snapshot.toolCallId },
            { label: { textKey: `${KEY}.approval-card-field-request` }, value: snapshot.requestId },
            { label: { textKey: `${KEY}.approval-card-field-action` }, value: view.actionId },
          ],
        },
      ],
    }],
  }
}

/** What the card of a Computer Use action shows. */
function computerUseRequest(view: Extract<TerminalApprovalView, { kind: 'confirmation' }>): ApprovalRequest {
  return {
    kind: 'host-computer-use',
    labels: { titleKey: `${KEY}.computer-use-confirm`, approveKey: `${KEY}.computer-use-allow`, rejectKey: `${KEY}.cancel` },
    units: [{
      rows: [{
        body: view.summary,
        meta: [view.serverName, view.toolName].filter((part): part is string => Boolean(part)),
        fields: [
          ...(view.turnId ? [{ label: { textKey: `${KEY}.approval-card-field-turn` }, value: view.turnId }] : []),
          ...(view.toolCallId ? [{ label: { textKey: `${KEY}.approval-card-field-call` }, value: view.toolCallId }] : []),
        ],
      }],
    }],
  }
}

/** The ids of the tool calls that a chat shows, from its messages and the reply that streams now. */
export function toolCallIdsOf(messages: ChatHistoryItem[], streaming?: StreamingAssistantMessage) {
  const ids = new Set<string>()
  for (const message of [...messages, ...(streaming ? [streaming] : [])]) {
    if (message.role !== 'assistant')
      continue
    for (const slice of message.slices) {
      if (slice.type === 'tool-call')
        ids.add(slice.toolCall.toolCallId)
    }
  }
  return ids
}

/**
 * The approvals that the Desktop Host asks for in one chat window. Each action that waits shows as an approval card
 * under its tool call in the reply, and the decision of the owner goes back to Main.
 *
 * Use when:
 * - A chat window shows the history of the Runtime. Create one in the window, and dispose it with the window.
 */
export class HostApprovals {
  /** The actions of this window, by action id. A settled action stays, so its card keeps the decision. */
  readonly approvals = shallowReactive(new Map<string, HostApproval>())

  private readonly waiting = new Map<string, AbortController>()
  /** The actions that Main settled. Their decision does not go back to Main. */
  private readonly settledByMain = new Set<string>()
  private readonly stops: Array<() => void>

  constructor(private readonly host: {
    /** The Eventa context of this window. */
    context: EventaContext
    /** Reads the actions that wait now, for a window that opens while they wait. */
    list: () => Promise<TerminalApprovalView[]>
    /** Sends the decision of the owner to Main. */
    decide: (decision: { actionId: string, approved: boolean }) => Promise<boolean>
  }) {
    this.stops = [
      host.context.on(hostApprovalPresented, ({ body }) => body && this.present(body)),
      host.context.on(hostApprovalSettled, ({ body }) => body && this.settle(body.actionId, body.outcome)),
      host.context.on(hostApprovalReveal, ({ body }) => body && this.reveal(body.actionId)),
    ]
    void host.list().then(views => views.forEach(view => this.present(view))).catch(error => console.warn('Failed to read the waiting approvals:', errorMessageFrom(error)))
  }

  /** The approvals of a group of tool calls, for the cards under it. */
  of(toolCallIds: string[]) {
    return [...this.approvals.values()].filter(approval => approval.toolCallId && toolCallIds.includes(approval.toolCallId))
  }

  /**
   * The actions that wait and have no tool call among the shown ones, for example in another session. It reads the
   * shown tool calls only while an action waits.
   */
  unplaced(shownToolCalls: () => Set<string>) {
    const waiting = [...this.approvals.values()].filter(approval => !approval.settled)
    if (!waiting.length)
      return []
    const shown = shownToolCalls()
    return waiting.filter(approval => !approval.toolCallId || !shown.has(approval.toolCallId))
  }

  /** Stops listening to Main. This window stops waiting, and the cards of other chat windows can still decide. */
  dispose() {
    this.stops.forEach(stop => stop())
    for (const actionId of this.waiting.keys()) {
      const approval = this.approvals.get(actionId)
      if (approval)
        releaseApproval(approval.cardId)
    }
    this.waiting.clear()
  }

  private present(view: TerminalApprovalView) {
    if (this.approvals.has(view.actionId))
      return
    const cardId = `host-approval:${view.actionId}`
    this.approvals.set(view.actionId, { view, cardId, toolCallId: view.kind === 'terminal' ? view.snapshot.toolCallId : view.toolCallId, settled: false })
    const controller = new AbortController()
    this.waiting.set(view.actionId, controller)
    void requestApproval(cardId, view.kind === 'terminal' ? commandRequest(view) : computerUseRequest(view), controller.signal).then(async (decision) => {
      this.waiting.delete(view.actionId)
      const approval = this.approvals.get(view.actionId)
      if (approval)
        this.approvals.set(view.actionId, { ...approval, settled: true })
      if (!decision || this.settledByMain.has(view.actionId))
        return
      await this.host.decide({ actionId: view.actionId, approved: decision.approved }).catch(error => console.warn('Failed to send an approval decision:', errorMessageFrom(error)))
    })
  }

  private settle(actionId: string, outcome: HostApprovalOutcome) {
    const approval = this.approvals.get(actionId)
    const controller = this.waiting.get(actionId)
    if (!approval || !controller)
      return
    this.settledByMain.add(actionId)
    if (outcome === 'closed')
      controller.abort()
    else
      decideApproval(approval.cardId, { approved: outcome === 'approved' })
  }

  private reveal(actionId: string) {
    void nextTick(() => {
      const card = document.querySelector(`[data-host-approval="${CSS.escape(actionId)}"]`)
      card?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    })
  }
}

/** The host approvals of the chat window, for the cards that its history shows. */
export const hostApprovalsKey: InjectionKey<HostApprovals> = Symbol('host-approvals')

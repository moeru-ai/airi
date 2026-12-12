import type { ChatHistoryItem, StreamingAssistantMessage } from '@proj-airi/stage-ui/types/chat'
import type { InjectionKey } from 'vue'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { releaseApproval, requestApproval, settleApproval } from '@proj-airi/stage-ui/tools/approval'
import { nextTick, shallowReactive } from 'vue'

import { cardIdOf, cardRequestOf } from './host-approval-card'

/** One action that waits, or waited, for the owner in this window. */
export interface HostApproval {
  view: TerminalApprovalView
  cardId: string
  toolCallId?: string
  settled: boolean
}

/** The actions that wait in Main, as a chat window hears them, and the decisions that it sends back. */
export interface HostApprovalChannel {
  list: () => Promise<TerminalApprovalView[]>
  decide: (decision: { actionId: string, approved: boolean }) => Promise<boolean>
  subscribe: (handlers: {
    presented: (view: TerminalApprovalView) => void
    settled: (actionId: string, outcome: HostApprovalOutcome) => void
    reveal: (actionId: string) => void
  }) => () => void
}

/** The tool calls in a chat, including the reply that streams now. */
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
 * The approvals that the Desktop Host asks for in one chat window. The decision of the owner goes back to Main, and
 * every card shows the outcome that Main reports.
 */
export class HostApprovals {
  /** The actions of this window, by action id. A settled action stays, so its card keeps the outcome. */
  readonly approvals = shallowReactive(new Map<string, HostApproval>())

  private readonly waiting = new Set<string>()
  /** The actions that Main settled. A decision of this window no longer goes to Main for them. */
  private readonly settledByMain = new Set<string>()
  private readonly stop: () => void

  constructor(private readonly channel: HostApprovalChannel) {
    this.stop = channel.subscribe({
      presented: view => this.present(view),
      settled: (actionId, outcome) => this.settle(actionId, outcome),
      reveal: actionId => this.reveal(actionId),
    })
    void channel.list().then(views => views.forEach(view => this.present(view))).catch(error => console.warn('Failed to read the waiting approvals:', errorMessageFrom(error)))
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
    this.stop()
    this.waiting.forEach(actionId => releaseApproval(cardIdOf(actionId)))
    this.waiting.clear()
  }

  private present(view: TerminalApprovalView) {
    if (this.approvals.has(view.actionId))
      return
    this.approvals.set(view.actionId, { view, cardId: cardIdOf(view.actionId), toolCallId: view.kind === 'terminal' ? view.snapshot.toolCallId : view.toolCallId, settled: false })
    this.waiting.add(view.actionId)
    void requestApproval(cardIdOf(view.actionId), cardRequestOf(view)).then(async (decision) => {
      this.waiting.delete(view.actionId)
      this.markSettled(view.actionId)
      if (decision && !this.settledByMain.has(view.actionId))
        await this.channel.decide({ actionId: view.actionId, approved: decision.approved }).catch(error => console.warn('Failed to send an approval decision:', errorMessageFrom(error)))
    })
  }

  /** Main owns the outcome. Its outcome replaces a decision that this window showed before. */
  private settle(actionId: string, outcome: HostApprovalOutcome) {
    if (!this.approvals.has(actionId))
      return
    this.settledByMain.add(actionId)
    this.markSettled(actionId)
    // `closed` shows that the action did not run.
    settleApproval(cardIdOf(actionId), outcome === 'closed' ? undefined : { approved: outcome === 'approved' })
  }

  private markSettled(actionId: string) {
    const approval = this.approvals.get(actionId)
    if (approval && !approval.settled)
      this.approvals.set(actionId, { ...approval, settled: true })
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

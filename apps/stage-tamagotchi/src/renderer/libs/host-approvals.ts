import type { ChatHistoryItem, StreamingAssistantMessage } from '@proj-airi/stage-ui/types/chat'
import type { ComputedRef, InjectionKey } from 'vue'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { settleApproval } from '@proj-airi/stage-ui/tools/approval'
import { computed, nextTick, onScopeDispose, shallowReactive, watch } from 'vue'

import { cardIdOf, HostApprovalCards, OUTCOME_DECISIONS } from './host-approval-card'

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
  decide: (decision: { actionId: string, approved: boolean }) => Promise<void>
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
  /**
   * The actions that wait and whose tool call the history does not show, for example in another session, in a hidden
   * message, or in a row that the history does not render because the reader scrolled away. These cards show above the
   * composer, and the history skips them. It reads the shown tool calls only while an action waits.
   */
  readonly unplaced: ComputedRef<HostApproval[]>

  private readonly cards = new HostApprovalCards()
  /** The tool calls of each group whose row the history renders now. */
  private readonly renderedGroups = shallowReactive(new Map<object, readonly string[]>())
  /** The actions that Main settled. A decision of this window no longer goes to Main for them. */
  private readonly settledByMain = new Set<string>()
  private readonly stop: () => void

  constructor(private readonly channel: HostApprovalChannel, shownToolCalls: () => Set<string>) {
    this.unplaced = computed(() => {
      const waiting = [...this.approvals.values()].filter(approval => !approval.settled)
      if (!waiting.length)
        return []
      const shown = shownToolCalls()
      const rendered = new Set([...this.renderedGroups.values()].flat())
      return waiting.filter(approval => !approval.toolCallId || !shown.has(approval.toolCallId) || !rendered.has(approval.toolCallId))
    })
    this.stop = channel.subscribe({
      presented: view => this.present(view),
      settled: (actionId, outcome) => this.settle(actionId, outcome),
      reveal: actionId => this.reveal(actionId),
    })
    void channel.list().then(views => views.forEach(view => this.present(view))).catch(error => console.warn('Failed to read the waiting approvals:', errorMessageFrom(error)))
  }

  /**
   * Marks the tool calls of a group in the history as rendered while the scope of the caller lives. The history renders
   * only the rows near its view, so the card of a row that it does not render waits above the composer.
   */
  trackRendered(toolCallIds: () => readonly string[]) {
    const group = {}
    watch(() => toolCallIds().join('\n'), () => this.renderedGroups.set(group, toolCallIds()), { immediate: true })
    onScopeDispose(() => this.renderedGroups.delete(group))
  }

  /** The actions of these tool calls that the history shows. Each action shows in one place only. */
  placedIn(toolCallIds: readonly string[]) {
    const unplaced = new Set(this.unplaced.value.map(approval => approval.view.actionId))
    return [...this.approvals.values()].filter(approval =>
      approval.toolCallId && toolCallIds.includes(approval.toolCallId) && !unplaced.has(approval.view.actionId))
  }

  /** Stops listening to Main. This window stops waiting, and the cards of other chat windows can still decide. */
  dispose() {
    this.stop()
    this.cards.releaseAll()
  }

  private present(view: TerminalApprovalView) {
    if (this.approvals.has(view.actionId))
      return
    this.approvals.set(view.actionId, { view, cardId: cardIdOf(view.actionId), toolCallId: view.kind === 'terminal' ? view.snapshot.toolCallId : view.toolCallId, settled: false })
    void this.cards.open(view).then(async (approved) => {
      this.markSettled(view.actionId)
      if (approved !== undefined && !this.settledByMain.has(view.actionId))
        await this.channel.decide({ actionId: view.actionId, approved }).catch(error => console.warn('Failed to send an approval decision:', errorMessageFrom(error)))
    })
  }

  /** Main owns the outcome. Its outcome replaces a decision that this window showed before. */
  private settle(actionId: string, outcome: HostApprovalOutcome) {
    if (!this.approvals.has(actionId))
      return
    this.settledByMain.add(actionId)
    this.markSettled(actionId)
    settleApproval(cardIdOf(actionId), OUTCOME_DECISIONS[outcome])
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

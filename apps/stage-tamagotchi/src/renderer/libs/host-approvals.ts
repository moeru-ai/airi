import type { ChatHistoryItem, StreamingAssistantMessage } from '@proj-airi/stage-ui/types/chat'
import type { MaybeComputedElementRef } from '@vueuse/core'
import type { ComputedRef, InjectionKey, Ref } from 'vue'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { settleApproval } from '@proj-airi/stage-ui/tools/approval'
import { useIntersectionObserver } from '@vueuse/core'
import { computed, nextTick, onScopeDispose, shallowReactive } from 'vue'

import { cardIdOf, HostApprovalCards, OUTCOME_DECISIONS, scriptRecipeOf } from './host-approval-card'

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
  /** Resolves to whether Main took the decision. */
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
  /**
   * The actions that wait and whose place in the history is out of view, for example in another session, in a hidden
   * message, or under a tool call that the reader scrolled away from. These cards show above the composer, and the
   * history skips them. It reads the shown tool calls only while an action waits.
   */
  readonly unplaced: ComputedRef<HostApproval[]>

  private readonly cards = new HostApprovalCards()
  /** The tool calls of each group whose place for cards is in the view of the history now. */
  private readonly groupsInView = shallowReactive(new Map<object, () => readonly string[]>())
  /** The actions that Main settled. A decision of this window no longer goes to Main for them. */
  private readonly settledByMain = new Set<string>()
  private readonly stop: () => void

  constructor(
    private readonly channel: HostApprovalChannel,
    private readonly history: {
      /** The tool calls of the messages that the history shows. A hidden message keeps its rows but shows nothing. */
      shownToolCalls: () => Set<string>
      /** The area that the history shows its messages in. */
      root: MaybeComputedElementRef
      /**
       * The insets of the root that other parts cover, for example the composer, as a CSS `rootMargin`. A ref, so the
       * observers rebuild only when the margin changes.
       */
      rootMargin: Readonly<Ref<string>>
    },
    private readonly onDecided?: (lane: 'terminal' | 'computer_use', approved: boolean) => void,
    /**
     * What "always" grants for a recipe, read when its question shows. The recipe can declare another purpose while the
     * question waits, and the yes does not hold for that one. The returned function makes the grant.
     */
    private readonly alwaysOf?: (recipeId: string) => () => void,
  ) {
    this.unplaced = computed(() => {
      const waiting = [...this.approvals.values()].filter(approval => !approval.settled)
      if (!waiting.length)
        return []
      const shown = history.shownToolCalls()
      const inView = new Set([...this.groupsInView.values()].flatMap(toolCallIds => toolCallIds()))
      return waiting.filter(approval => !approval.toolCallId || !shown.has(approval.toolCallId) || !inView.has(approval.toolCallId))
    })
    this.stop = channel.subscribe({
      presented: view => this.present(view),
      settled: (actionId, outcome) => this.settle(actionId, outcome),
      reveal: actionId => this.reveal(actionId),
    })
    void channel.list().then(views => views.forEach(view => this.present(view))).catch(error => console.warn('Failed to read the waiting approvals:', errorMessageFrom(error)))
  }

  /**
   * Watches the place for the cards of a group, while the scope of the caller lives. A card shows there only while that
   * place is in view. The history mounts rows near its view too, and a long reply is one row, so mounted is not enough.
   */
  trackPlace(place: Readonly<Ref<HTMLElement | null>>, toolCallIds: () => readonly string[]) {
    const group = {}
    useIntersectionObserver(place, (entries) => {
      if (entries.at(-1)?.isIntersecting)
        this.groupsInView.set(group, toolCallIds)
      else
        this.groupsInView.delete(group)
    }, { root: this.history.root, rootMargin: this.history.rootMargin })
    onScopeDispose(() => this.groupsInView.delete(group))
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
    const recipeId = scriptRecipeOf(view)
    const grant = recipeId === undefined ? undefined : this.alwaysOf?.(recipeId)
    void this.cards.open(view).then(async (decision) => {
      const approved = decision?.approved
      this.markSettled(view.actionId)
      if (approved !== undefined && !this.settledByMain.has(view.actionId)) {
        this.onDecided?.(view.kind === 'terminal' ? 'terminal' : 'computer_use', approved)
        const taken = await this.channel.decide({ actionId: view.actionId, approved }).catch(error => console.warn('Failed to send an approval decision:', errorMessageFrom(error)))
        if (taken && decision?.always)
          grant?.()
      }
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

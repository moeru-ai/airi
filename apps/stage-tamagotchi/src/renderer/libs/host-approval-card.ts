import type { ApprovalDecision, ApprovalRequest, ApprovalText } from '@proj-airi/stage-ui/tools/approval'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { requestLocalApproval, settleApproval } from '@proj-airi/stage-ui/tools/approval'

/**
 * The id of the card of an action in `approvalStates`. The cards of tool calls there use the tool call id, and the
 * prefix keeps a host card from taking the id of one of them.
 */
export const cardIdOf = (actionId: string) => `host-approval:${actionId}`

/** Names the recipe whose card asks, so the owner tells it apart from an action of the character. */
function recipeMeta(name: string | undefined): ApprovalText[] {
  return name ? [{ textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-recipe', params: { name } }] : []
}

/**
 * The answers to a call of a card script, as for each other capability of a recipe (see `script-card.vue`). The card shows
 * one command, so the button names the recipe that it allows.
 */
const SCRIPT_ANSWERS = { approveKey: 'stage.chat.card-permission.allow-once', alwaysKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-always-recipe', rejectKey: 'stage.chat.card-permission.deny' }

/** Who started the action, when a card did. */
const originOf = (view: TerminalApprovalView) => view.kind === 'terminal' ? view.submission.origin : view.origin

/** The recipe whose card script makes the call. */
export function scriptRecipeOf(view: TerminalApprovalView) {
  const origin = originOf(view)
  return origin?.script ? origin.recipeId : undefined
}

function commandRequest(view: Extract<TerminalApprovalView, { kind: 'terminal' }>): ApprovalRequest {
  const { snapshot } = view
  return {
    kind: 'host-terminal',
    labels: { titleKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-title', approveKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-allow', rejectKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-reject', ...(scriptRecipeOf(view) ? SCRIPT_ANSWERS : {}) },
    units: [{
      rows: [
        { inset: true, text: snapshot.command, meta: [...recipeMeta(originOf(view)?.recipeName), snapshot.effectiveCwd, snapshot.shell] },
        {
          fields: [
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-directory-source' }, value: { textKey: snapshot.cwdSource === 'argument' ? 'tamagotchi.stage.chat-window.computer-tools.approval-card-cwd-argument' : 'tamagotchi.stage.chat-window.computer-tools.approval-card-cwd-runner-state' } },
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-executor' }, value: `${view.serverName} · ${snapshot.executorPlatform} · PID ${snapshot.executorPid}` },
            ...(Number.isFinite(view.expiresAt) ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-expires' }, value: { time: view.expiresAt } }] : []),
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-arguments' }, value: JSON.stringify(snapshot.argv) },
            ...(view.submission.turnId ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-turn' }, value: view.submission.turnId }] : []),
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-call' }, value: snapshot.toolCallId },
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-request' }, value: snapshot.requestId },
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-action' }, value: view.actionId },
          ],
        },
      ],
    }],
  }
}

function computerUseRequest(view: Extract<TerminalApprovalView, { kind: 'confirmation' }>): ApprovalRequest {
  return {
    kind: 'host-computer-use',
    labels: { titleKey: 'tamagotchi.stage.chat-window.computer-tools.computer-use-confirm', approveKey: 'tamagotchi.stage.chat-window.computer-tools.computer-use-allow', rejectKey: 'tamagotchi.stage.chat-window.computer-tools.cancel', ...(scriptRecipeOf(view) ? SCRIPT_ANSWERS : {}) },
    units: [{
      rows: [{
        body: view.summary,
        meta: [...recipeMeta(originOf(view)?.recipeName), ...[view.serverName, view.toolName].filter((part): part is string => Boolean(part))],
        fields: [
          ...(view.turnId ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-turn' }, value: view.turnId }] : []),
          ...(view.toolCallId ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-call' }, value: view.toolCallId }] : []),
        ],
      }],
    }],
  }
}

/** The card that each outcome of Main shows. `closed` shows that the action did not run. */
export const OUTCOME_DECISIONS: Record<HostApprovalOutcome, ApprovalDecision | undefined> = {
  approved: { approved: true },
  rejected: { approved: false },
  closed: undefined,
}

/**
 * The approval cards that one chat window waits on. An action has one card in every chat window, and the owner decides
 * on any of them. Each card stays in its window: Main sends the action to each window, and the decision goes to Main
 * over IPC, never over the shared approval channel.
 */
export class HostApprovalCards {
  private readonly waiting = new Set<string>()

  /** Resolves with the decision of the owner, or none when the card closes first. */
  async open(view: TerminalApprovalView): Promise<ApprovalDecision | undefined> {
    this.waiting.add(view.actionId)
    const request = view.kind === 'terminal' ? commandRequest(view) : computerUseRequest(view)
    const decision = await requestLocalApproval(cardIdOf(view.actionId), request)
    this.waiting.delete(view.actionId)
    return decision
  }

  /** Stops waiting in this window. The cards of other chat windows can still decide. */
  releaseAll() {
    this.waiting.forEach(actionId => settleApproval(cardIdOf(actionId), undefined))
    this.waiting.clear()
  }
}

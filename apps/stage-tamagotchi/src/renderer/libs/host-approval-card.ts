import type { ApprovalDecision, ApprovalRequest } from '@proj-airi/stage-ui/tools/approval'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { releaseApproval, requestApproval, settleApproval } from '@proj-airi/stage-ui/tools/approval'

/** The approval card of an action. Every chat window shows the same card. */
export const cardIdOf = (actionId: string) => `host-approval:${actionId}`

function commandRequest(view: Extract<TerminalApprovalView, { kind: 'terminal' }>): ApprovalRequest {
  const { snapshot } = view
  return {
    kind: 'host-terminal',
    labels: { titleKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-title', approveKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-allow', rejectKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-command-reject' },
    units: [{
      rows: [
        { inset: true, text: snapshot.command, meta: [snapshot.effectiveCwd, snapshot.shell] },
        {
          fields: [
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-directory-source' }, value: { textKey: snapshot.cwdSource === 'argument' ? 'tamagotchi.stage.chat-window.computer-tools.approval-card-cwd-argument' : 'tamagotchi.stage.chat-window.computer-tools.approval-card-cwd-runner-state' } },
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-executor' }, value: `${view.serverName} · ${snapshot.executorPlatform} · PID ${snapshot.executorPid}` },
            { label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-expires' }, value: { time: view.expiresAt } },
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
    labels: { titleKey: 'tamagotchi.stage.chat-window.computer-tools.computer-use-confirm', approveKey: 'tamagotchi.stage.chat-window.computer-tools.computer-use-allow', rejectKey: 'tamagotchi.stage.chat-window.computer-tools.cancel' },
    units: [{
      rows: [{
        body: view.summary,
        meta: [view.serverName, view.toolName].filter((part): part is string => Boolean(part)),
        fields: [
          ...(view.turnId ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-turn' }, value: view.turnId }] : []),
          ...(view.toolCallId ? [{ label: { textKey: 'tamagotchi.stage.chat-window.computer-tools.approval-card-field-call' }, value: view.toolCallId }] : []),
        ],
      }],
    }],
  }
}

/** The card that each outcome of Main shows. `closed` shows that the action did not run. */
const DECISIONS: Record<HostApprovalOutcome, ApprovalDecision | undefined> = {
  approved: { approved: true },
  rejected: { approved: false },
  closed: undefined,
}

/**
 * The approval cards that one chat window waits on. An action has one card in every chat window. The owner decides on
 * any of them, and the outcome that Main reports replaces that decision on every card.
 */
export class HostApprovalCards {
  private readonly waiting = new Set<string>()

  /** Resolves with the decision of the owner, or none when the card closes first. */
  async open(view: TerminalApprovalView): Promise<boolean | undefined> {
    this.waiting.add(view.actionId)
    const request = view.kind === 'terminal' ? commandRequest(view) : computerUseRequest(view)
    const decision = await requestApproval(cardIdOf(view.actionId), request)
    this.waiting.delete(view.actionId)
    return decision?.approved
  }

  settle(actionId: string, outcome: HostApprovalOutcome) {
    settleApproval(cardIdOf(actionId), DECISIONS[outcome])
  }

  /** Stops waiting in this window. The cards of other chat windows can still decide. */
  releaseAll() {
    this.waiting.forEach(actionId => releaseApproval(cardIdOf(actionId)))
    this.waiting.clear()
  }
}

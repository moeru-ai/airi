import type { ApprovalDecision, ApprovalRequest } from '@proj-airi/stage-ui/tools/approval'

import type { HostApprovalOutcome, TerminalApprovalView } from '../../shared/eventa/terminal-approval'

import { releaseApproval, requestApproval, settleApproval } from '@proj-airi/stage-ui/tools/approval'

const KEY = 'tamagotchi.stage.chat-window.computer-tools'

/** The approval card of an action. Every chat window shows the same card. */
export const cardIdOf = (actionId: string) => `host-approval:${actionId}`

/** The card of a prepared command. Its labels are i18n keys, so the card follows the language of the app. */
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

/** The card of a Computer Use action. */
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

/** Shows the card of an action in this window. Resolves with the decision of the owner, or none when the card closes first. */
export function openCard(view: TerminalApprovalView): Promise<ApprovalDecision | undefined> {
  return requestApproval(cardIdOf(view.actionId), view.kind === 'terminal' ? commandRequest(view) : computerUseRequest(view))
}

/** Shows the outcome that Main reports, in every window. `closed` shows that the action did not run. */
export function settleCard(actionId: string, outcome: HostApprovalOutcome) {
  settleApproval(cardIdOf(actionId), outcome === 'closed' ? undefined : { approved: outcome === 'approved' })
}

/** Stops waiting for the card in this window only. Other windows keep their card. */
export function releaseCard(actionId: string) {
  releaseApproval(cardIdOf(actionId))
}

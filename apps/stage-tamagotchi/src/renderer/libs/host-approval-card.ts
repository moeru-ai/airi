import type { ApprovalRequest } from '@proj-airi/stage-ui/tools/approval'

import type { TerminalApprovalView } from '../../shared/eventa/terminal-approval'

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

/** The card of an action. Its labels are i18n keys, so the card follows the language of the app. */
export function cardRequestOf(view: TerminalApprovalView): ApprovalRequest {
  return view.kind === 'terminal' ? commandRequest(view) : computerUseRequest(view)
}

import type { WebContents } from 'electron'

import type { ApprovalGrantMode, ApprovalGrantPreview, ApprovalGrantResult, TurboLane } from '../../../../shared/eventa/terminal-approval'
import type { PendingActionManager } from './action-manager'

import { readAutoScope, sanitizeAllowedApps } from './auto-policy'
import { ConsentPreviews } from './consent-previews'

/**
 * The approval modes of the chats of the Runtime. A wider mode keeps the scope that its note showed, and only the latest
 * note grants it. A remembered mode shows no note and brings no token, so it reads its scope when it applies.
 */
export class ApprovalGrants {
  private readonly previews = new ConsentPreviews()

  constructor(private readonly actions: PendingActionManager, private readonly sources: {
    getRuntime: () => WebContents | undefined
    readCommandWorkspace?: () => Promise<string | undefined>
    readForegroundApp?: () => Promise<{ appName: string, windowTitle?: string, isSelf?: boolean } | undefined>
    readOpenApps?: () => Promise<string[]>
    ensureBundledTerminalEnabled?: () => Promise<{ enabled: boolean, started: boolean }>
  }) {}

  /** The note of a wider mode freezes its scope under a token. */
  async preview(runtime: WebContents, sessionId: string, lane: TurboLane, mode: 'auto' | 'full', allowedApps?: readonly string[]): Promise<ApprovalGrantPreview> {
    const scope = await readAutoScope(lane, mode, { ...this.sources, extraAllowedApps: allowedApps })
    if ('unavailableReason' in scope)
      return scope
    const token = this.previews.freeze({ runtimeId: runtime.id, sessionId, lane }, mode, scope)
    let availableApps: string[] | undefined
    if (lane === 'computer_use' && mode === 'auto' && this.sources.readOpenApps) {
      const openApps = await this.sources.readOpenApps().catch(() => [])
      const merged = sanitizeAllowedApps(scope.frozenAppName, [...(scope.allowedApps ?? []), ...openApps])
      if (merged.length > 0)
        availableApps = merged
    }
    return {
      token,
      workspaceRoot: scope.workspaceRoot,
      appName: scope.frozenAppName,
      ...(scope.allowedApps ? { allowedApps: [...scope.allowedApps] } : {}),
      ...(availableApps ? { availableApps } : {}),
    }
  }

  async grant(runtime: WebContents, sessionId: string, lane: TurboLane, mode: ApprovalGrantMode, token?: string, allowedApps?: readonly string[]): Promise<ApprovalGrantResult> {
    if (mode === 'ask') {
      this.actions.setGrant(lane, sessionId, runtime.id, 'ask')
      return 'ask'
    }
    // A note that another window replaced showed a scope that no longer applies, so its agreement grants nothing, also
    // when the mode is on already.
    const agreed = token === undefined ? undefined : this.previews.take({ runtimeId: runtime.id, sessionId, lane }, mode, token)
    if (token !== undefined && !agreed)
      return { unavailableReason: 'consent_stale' }
    // The note that the owner agreed to applies its scope, also when the mode is on already. With the same scope, the
    // grant stays and Auto starts its time again. A mode without a note keeps its scope.
    if (!agreed && this.actions.grantMode(lane, sessionId, runtime.id) === mode) {
      if (mode === 'full')
        await this.sources.ensureBundledTerminalEnabled?.().catch(error => console.warn('[ApprovalGrants] Failed to auto-enable bundled Terminal MCP:', error))
      return mode
    }
    const scope = agreed ?? await readAutoScope(lane, mode, { ...this.sources, extraAllowedApps: allowedApps })
    if ('unavailableReason' in scope)
      return scope
    // The Runtime can change while the scope is read. A grant for a Runtime that left applies nothing.
    if (runtime !== this.sources.getRuntime())
      return this.actions.grantMode(lane, sessionId, runtime.id)
    this.actions.setGrant(lane, sessionId, runtime.id, mode, scope)
    if (mode === 'full')
      await this.sources.ensureBundledTerminalEnabled?.().catch(error => console.warn('[ApprovalGrants] Failed to auto-enable bundled Terminal MCP:', error))
    return mode
  }
}

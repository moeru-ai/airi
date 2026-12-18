/**
 * Stable codes for task working-set failures that a person can read.
 * The English message stays with the throw site for logs and tests.
 * The chat boundary translates the code through `stage.chat.task-contexts.errors.<code>`.
 */
export type TaskErrorCode
  = | 'provider-url'
    | 'provider-private'
    | 'provider-tools'
    | 'route-changed'
    | 'no-task-selected'
    | 'task-changed'
    | 'history-reordered'
    | 'history-edited'
    | 'history-changed'
    | 'state-unavailable'
    | 'state-lost'
    | 'storage-unavailable'
    | 'storage-unverifiable'
    | 'session-unavailable'
    | 'session-changed'
    | 'locking-unavailable'
    | 'already-sending'
    | 'mode-changed'
    | 'invalid-index'
    | 'notice-or-recipe'
    | 'owner-input-only'
    | 'unsettled-turn'
    | 'turn-unsettled'
    | 'nonportable-receipt'
    | 'unsettled-tool-receipt'
    | 'ambiguous-message'
    | 'request-settled'
    | 'state-changed'
    | 'journal-changed'
    | 'voice-transcript'
    | 'media-unsupported'
    | 'media-too-large'
    | 'media-missing'
    | 'media-mismatch'
    | 'vision-unsupported'
    | 'evidence-limit'
    | 'evidence-key'
    | 'evidence-source-missing'
    | 'evidence-mismatch'
    | 'evidence-budget'

export class TaskContextError extends Error {
  constructor(readonly code: TaskErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TaskContextError'
  }
}

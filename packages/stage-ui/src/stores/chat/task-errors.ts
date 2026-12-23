/**
 * Stable codes for task working-set failures that a person can read.
 * The English message stays with the throw site for logs and tests.
 * The chat boundary translates the code through `stage.chat.task-contexts.errors.<code>`.
 */
const taskErrorMessages = {
  'provider-url': t => t('stage.chat.task-contexts.errors.provider-url'),
  'provider-private': t => t('stage.chat.task-contexts.errors.provider-private'),
  'provider-tools': t => t('stage.chat.task-contexts.errors.provider-tools'),
  'route-changed': t => t('stage.chat.task-contexts.errors.route-changed'),
  'no-task-selected': t => t('stage.chat.task-contexts.errors.no-task-selected'),
  'task-changed': t => t('stage.chat.task-contexts.errors.task-changed'),
  'history-reordered': t => t('stage.chat.task-contexts.errors.history-reordered'),
  'history-edited': t => t('stage.chat.task-contexts.errors.history-edited'),
  'history-changed': t => t('stage.chat.task-contexts.errors.history-changed'),
  'state-unavailable': t => t('stage.chat.task-contexts.errors.state-unavailable'),
  'state-lost': t => t('stage.chat.task-contexts.errors.state-lost'),
  'storage-unavailable': t => t('stage.chat.task-contexts.errors.storage-unavailable'),
  'storage-unverifiable': t => t('stage.chat.task-contexts.errors.storage-unverifiable'),
  'session-unavailable': t => t('stage.chat.task-contexts.errors.session-unavailable'),
  'session-changed': t => t('stage.chat.task-contexts.errors.session-changed'),
  'locking-unavailable': t => t('stage.chat.task-contexts.errors.locking-unavailable'),
  'already-sending': t => t('stage.chat.task-contexts.errors.already-sending'),
  'mode-changed': t => t('stage.chat.task-contexts.errors.mode-changed'),
  'invalid-index': t => t('stage.chat.task-contexts.errors.invalid-index'),
  'notice-or-recipe': t => t('stage.chat.task-contexts.errors.notice-or-recipe'),
  'owner-input-only': t => t('stage.chat.task-contexts.errors.owner-input-only'),
  'unsettled-turn': t => t('stage.chat.task-contexts.errors.unsettled-turn'),
  'turn-unsettled': t => t('stage.chat.task-contexts.errors.turn-unsettled'),
  'nonportable-receipt': t => t('stage.chat.task-contexts.errors.nonportable-receipt'),
  'unsettled-tool-receipt': t => t('stage.chat.task-contexts.errors.unsettled-tool-receipt'),
  'ambiguous-message': t => t('stage.chat.task-contexts.errors.ambiguous-message'),
  'request-settled': t => t('stage.chat.task-contexts.errors.request-settled'),
  'state-changed': t => t('stage.chat.task-contexts.errors.state-changed'),
  'journal-changed': t => t('stage.chat.task-contexts.errors.journal-changed'),
  'voice-transcript': t => t('stage.chat.task-contexts.errors.voice-transcript'),
  'media-unsupported': t => t('stage.chat.task-contexts.errors.media-unsupported'),
  'media-too-large': t => t('stage.chat.task-contexts.errors.media-too-large'),
  'media-missing': t => t('stage.chat.task-contexts.errors.media-missing'),
  'media-mismatch': t => t('stage.chat.task-contexts.errors.media-mismatch'),
  'vision-unsupported': t => t('stage.chat.task-contexts.errors.vision-unsupported'),
  'evidence-limit': t => t('stage.chat.task-contexts.errors.evidence-limit'),
  'evidence-key': t => t('stage.chat.task-contexts.errors.evidence-key'),
  'evidence-source-missing': t => t('stage.chat.task-contexts.errors.evidence-source-missing'),
  'evidence-mismatch': t => t('stage.chat.task-contexts.errors.evidence-mismatch'),
  'evidence-budget': t => t('stage.chat.task-contexts.errors.evidence-budget'),
} satisfies Record<string, (t: (key: string) => string) => string>

export type TaskErrorCode = keyof typeof taskErrorMessages

export class TaskContextError extends Error {
  constructor(readonly code: TaskErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TaskContextError'
  }

  localizedMessage(t: (key: string) => string) {
    return taskErrorMessages[this.code](t)
  }
}

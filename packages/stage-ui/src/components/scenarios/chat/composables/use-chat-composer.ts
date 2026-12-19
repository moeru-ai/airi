import type { Ref, ShallowRef } from 'vue'

import type { ChatHistoryItem } from '../../../../types/chat'
import type { ChatHistoryReplyPayload } from '../reply'

import { errorMessageFrom } from '@moeru/std'
import { commandOf, leadingNameOf } from '@proj-airi/core-agent'
import { nanoid } from 'nanoid'
import { shallowReadonly, shallowRef, watch } from 'vue'

import { isChatReplyTargetMessage } from '../reply'

/** An immutable snapshot of a composer when a send starts, which the composer passes to the chat domain. */
export interface ChatComposerSubmission<TAttachment> {
  attachments: TAttachment[]
  /** Identity of the user message that the submission becomes, for `ChatSendPayload.messageId`. */
  messageId: string
  sessionId: string
  replyToMessageId?: string
  /** User text without reply presentation text. */
  text: string
  /** The recipe that the owner picked in the `/` menu for the code word at the start of `text`, for `ChatSendPayload.recipeId`. */
  recipeId?: string
}

/** A recipe that the owner picked in the `/` menu, and the text that the pick wrote at the start of the draft. */
export interface ChatComposerCommand {
  recipeId: string
  /** The code word without its slash, as the menu wrote it into the draft. */
  word: string
  /** The name of the recipe that the menu wrote after a code word that several recipes share. */
  name?: string
}

/**
 * `sent`: the chat took the submission. `restored`: the send failed, and the composer has the draft again. `discarded`:
 * the send failed after the active session changed, or a reset or a removal of the session cancelled it. `ignored`: the
 * composer had nothing to send, or an input method was composing.
 */
export type ChatComposerSubmitResult = 'discarded' | 'ignored' | 'restored' | 'sent'

/** Hooks around the start of a send. The send waits for `beforeSend`, and `afterSendStarted` runs before the send settles. */
export interface ChatComposerSubmitOptions<TAttachment> {
  beforeSend?: (submission: ChatComposerSubmission<TAttachment>) => Promise<void>
  afterSendStarted?: (submission: ChatComposerSubmission<TAttachment>) => void
}

export interface UseChatComposerOptions<TAttachment> {
  /** A change clears the reply target. A failed send gives its draft back only while its session stays active. */
  activeSessionId: Readonly<Ref<string>>
  /**
   * When it rejects, the composer gets the draft back. The draft is discarded when the session changed meanwhile, or when
   * a reset or a removal of the session cancelled the send.
   */
  send: (submission: ChatComposerSubmission<TAttachment>) => Promise<unknown>
  /** Runs when a submission leaves the composer, before the composer clears the draft. */
  onSubmit?: (submission: ChatComposerSubmission<TAttachment>) => void
  /** Runs when the send of a submission fails, before the composer gives the draft back or drops it. */
  onSubmitFailed?: (submission: ChatComposerSubmission<TAttachment>) => void
  /**
   * Tells whether the chat already shows a failed send, for example as an error message in the history.
   * The composer shows `sendError` only for the other errors. Without this option, it shows each error.
   */
  isErrorHandled?: (error: unknown) => boolean
}

export interface ChatComposerController<TAttachment> {
  attachments: ShallowRef<TAttachment[]>
  draft: ShallowRef<string>
  /**
   * The recipe that the owner picked in the `/` menu. Several recipes can share a code word and even a name, so the
   * pick, not the text, names the recipe. An edit of the text that the pick wrote clears it.
   */
  command: ShallowRef<ChatComposerCommand | undefined>
  /** A submit while it is true is ignored, so the Enter that ends a composition sends nothing. */
  isComposing: ShallowRef<boolean>
  replyTarget: Readonly<Ref<ChatHistoryReplyPayload | undefined>>
  /** The reason of the last failed send that nothing else shows. It is empty after the next send or a session change. */
  sendError: Readonly<ShallowRef<string>>
  addAttachments: (...attachments: TAttachment[]) => void
  clearReply: () => void
  /** Clears the reply target when the deleted message owns it. */
  clearReplyForMessage: (message: ChatHistoryItem) => void
  /**
   * Call when a message left through another path, for example a waiting voice message with the composer text.
   * It clears the reply target and the last send error, as a submit does.
   */
  markSentElsewhere: () => void
  removeAttachment: (index: number) => void
  selectReply: (target: ChatHistoryReplyPayload) => void
  /** Submits one snapshot and restores it after a recoverable failure. */
  submit: (options?: ChatComposerSubmitOptions<TAttachment>) => Promise<ChatComposerSubmitResult>
}

function isCancelledSessionSend(error: unknown): boolean {
  const message = errorMessageFrom(error) ?? String(error)
  return message.includes('Chat session was reset before send could start')
    || message.includes('Chat session was removed before send completed')
}

/**
 * Owns transient chat input state and one optimistic send transaction.
 *
 * Each chat surface creates one controller. The controller does not synchronize
 * drafts or attachments across Electron renderers.
 */
export function useChatComposer<TAttachment = never>(options: UseChatComposerOptions<TAttachment>): ChatComposerController<TAttachment> {
  const attachments = shallowRef<TAttachment[]>([])
  const draft = shallowRef('')
  const command = shallowRef<ChatComposerCommand>()
  const isComposing = shallowRef(false)
  const replyTarget = shallowRef<ChatHistoryReplyPayload>()
  const sendError = shallowRef('')

  function addAttachments(...nextAttachments: TAttachment[]) {
    attachments.value = [...attachments.value, ...nextAttachments]
  }

  function clearReply() {
    replyTarget.value = undefined
  }

  function clearReplyForMessage(message: ChatHistoryItem) {
    if (isChatReplyTargetMessage(replyTarget.value, message))
      clearReply()
  }

  function markSentElsewhere() {
    clearReply()
    sendError.value = ''
  }

  function removeAttachment(index: number) {
    const attachment = attachments.value[index]
    if (!attachment)
      return

    attachments.value = attachments.value.filter((_, attachmentIndex) => attachmentIndex !== index)
  }

  function selectReply(target: ChatHistoryReplyPayload) {
    replyTarget.value = target
  }

  async function submit(submitOptions?: ChatComposerSubmitOptions<TAttachment>): Promise<ChatComposerSubmitResult> {
    if (isComposing.value || (!draft.value.trim() && attachments.value.length === 0))
      return 'ignored'

    const submission: ChatComposerSubmission<TAttachment> = {
      attachments: [...attachments.value],
      messageId: nanoid(),
      sessionId: options.activeSessionId.value,
      replyToMessageId: replyTarget.value?.message.id,
      text: draft.value,
      ...(command.value ? { recipeId: command.value.recipeId } : {}),
    }
    const submittedDraft = draft.value
    const submittedReply = replyTarget.value
    const submittedCommand = command.value

    options.onSubmit?.(submission)
    sendError.value = ''
    attachments.value = []
    draft.value = ''
    command.value = undefined
    replyTarget.value = undefined

    try {
      await submitOptions?.beforeSend?.(submission)
      const sendPromise = options.send(submission)
      submitOptions?.afterSendStarted?.(submission)
      await sendPromise
      return 'sent'
    }
    catch (error) {
      options.onSubmitFailed?.(submission)
      const canRestore = !isCancelledSessionSend(error)
        && options.activeSessionId.value === submission.sessionId

      if (!canRestore) {
        return 'discarded'
      }

      attachments.value = [...submission.attachments, ...attachments.value]
      draft.value = draft.value ? `${submittedDraft}\n${draft.value}` : submittedDraft
      // The failed text leads the draft again, so its own pick, or no pick, comes back with it. A failed send with no
      // text leaves the draft and its pick as the owner typed them.
      if (submittedDraft)
        command.value = submittedCommand
      if (!replyTarget.value)
        replyTarget.value = submittedReply
      if (!options.isErrorHandled?.(error))
        sendError.value = errorMessageFrom(error) ?? String(error)
      return 'restored'
    }
  }

  watch(options.activeSessionId, () => {
    clearReply()
    sendError.value = ''
  })

  // The pick holds while the draft starts with the text that it wrote: its code word (see `commandOf`), and the name of
  // its recipe after a shared code word, as a whole name (see `leadingNameOf`). Spaces before the code word do not count,
  // as for the host.
  watch(draft, (text) => {
    const picked = command.value
    if (!picked)
      return
    const typed = commandOf(text.trimStart())
    const keepsWord = typed?.word.toLowerCase() === picked.word.toLowerCase()
    const keepsName = !picked.name || (typed !== undefined && leadingNameOf(typed.rest, [picked.name]) !== undefined)
    if (!keepsWord || !keepsName)
      command.value = undefined
  })

  return {
    attachments,
    draft,
    command,
    isComposing,
    replyTarget: shallowReadonly(replyTarget),
    sendError: shallowReadonly(sendError),
    addAttachments,
    clearReply,
    clearReplyForMessage,
    markSentElsewhere,
    removeAttachment,
    selectReply,
    submit,
  }
}

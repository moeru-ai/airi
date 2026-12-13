import type { ChatHistoryReplyPayload } from '../reply'

import { describe, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'

import { useChatComposer } from './use-chat-composer'

describe('useChatComposer', () => {
  it('sends a native reply without changing the draft text', async () => {
    const activeSessionId = shallowRef('session-1')
    const send = vi.fn().mockResolvedValue(undefined)
    const composer = useChatComposer({ activeSessionId, send })
    const target: ChatHistoryReplyPayload = {
      label: 'AIRI',
      message: { id: 'assistant-1', role: 'assistant', content: 'Reply target', slices: [], tool_results: [] },
    }
    composer.draft.value = 'My answer'
    composer.selectReply(target)

    await expect(composer.submit()).resolves.toBe('sent')

    expect(send).toHaveBeenCalledWith({
      attachments: [],
      messageId: expect.any(String),
      sessionId: 'session-1',
      replyToMessageId: 'assistant-1',
      text: 'My answer',
    })
    expect(composer.draft.value).toBe('')
    expect(composer.replyTarget.value).toBeUndefined()
  })

  it('captures the submission before awaiting pre-send work', async () => {
    const activeSessionId = shallowRef('session-1')
    const send = vi.fn().mockResolvedValue(undefined)
    const composer = useChatComposer({ activeSessionId, send })
    composer.draft.value = 'Interrupt here'

    await composer.submit({
      beforeSend: async (submission) => {
        activeSessionId.value = 'session-2'
        expect(submission.sessionId).toBe('session-1')
        expect(submission.text).toBe('Interrupt here')
      },
    })

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      text: 'Interrupt here',
    }))
  })

  it('announces that sending started after invoking the send boundary', async () => {
    const events: string[] = []
    const activeSessionId = shallowRef('session-1')
    const send = vi.fn(async () => {
      events.push('send-started')
    })
    const composer = useChatComposer({ activeSessionId, send })
    composer.draft.value = 'Interrupt here'

    await composer.submit({
      afterSendStarted: () => events.push('announced'),
    })

    expect(events).toEqual(['send-started', 'announced'])
  })

  it('restores a failed send without replacing newer input state', async () => {
    const activeSessionId = shallowRef('session-1')
    const firstTarget: ChatHistoryReplyPayload = {
      label: 'AIRI',
      message: { id: 'assistant-1', role: 'assistant', content: 'First', slices: [], tool_results: [] },
    }
    const secondTarget: ChatHistoryReplyPayload = {
      label: 'You',
      message: { id: 'user-2', role: 'user', content: 'Second' },
    }
    let composer: ReturnType<typeof useChatComposer>
    const send = vi.fn(async () => {
      composer.draft.value = 'New draft'
      composer.selectReply(secondTarget)
      throw new Error('Provider failed')
    })
    composer = useChatComposer({ activeSessionId, send })
    composer.draft.value = 'My answer'
    composer.selectReply(firstTarget)

    await expect(composer.submit()).resolves.toBe('restored')

    expect(composer.draft.value).toBe('My answer\nNew draft')
    expect(composer.replyTarget.value).toStrictEqual(secondTarget)
  })

  // A chat store that never initialized failed each send and stored no error message, so Send did nothing
  // on screen (Issue #3766). The composer now shows each failed send that the chat does not show.
  it('shows the reason of a failed send that the chat does not show', async () => {
    const activeSessionId = shallowRef('session-1')
    const send = vi.fn().mockRejectedValueOnce(new Error('Chat is not ready')).mockResolvedValueOnce(undefined)
    const composer = useChatComposer({ activeSessionId, send, isErrorHandled: () => false })
    composer.draft.value = 'Hello'

    await expect(composer.submit()).resolves.toBe('restored')
    expect(composer.sendError.value).toBe('Chat is not ready')

    await expect(composer.submit()).resolves.toBe('sent')
    expect(composer.sendError.value).toBe('')
  })

  it('shows no reason for a failed send that the chat already shows', async () => {
    const handled = new Error('Provider failed')
    const send = vi.fn().mockRejectedValue(handled)
    const composer = useChatComposer({ activeSessionId: shallowRef('session-1'), send, isErrorHandled: error => error === handled })
    composer.draft.value = 'Hello'

    await expect(composer.submit()).resolves.toBe('restored')

    expect(composer.draft.value).toBe('Hello')
    expect(composer.sendError.value).toBe('')
  })

  it('clears the reason of a failed send after a session change', async () => {
    const activeSessionId = shallowRef('session-1')
    const composer = useChatComposer({ activeSessionId, send: vi.fn().mockRejectedValue(new Error('Chat is not ready')) })
    composer.draft.value = 'Hello'
    await composer.submit()
    expect(composer.sendError.value).toBe('Chat is not ready')

    activeSessionId.value = 'session-2'
    await nextTick()

    expect(composer.sendError.value).toBe('')
  })

  // A waiting voice message sends the composer text without `submit`. An old failure must not stay on a message that left.
  it('clears the reason of a failed send when a message leaves through another path', async () => {
    const composer = useChatComposer({ activeSessionId: shallowRef('session-1'), send: vi.fn().mockRejectedValue(new Error('Chat is not ready')) })
    composer.draft.value = 'Hello'
    await composer.submit()
    const target: ChatHistoryReplyPayload = {
      label: 'AIRI',
      message: { id: 'assistant-1', role: 'assistant', content: 'Reply target', slices: [], tool_results: [] },
    }
    composer.selectReply(target)
    expect(composer.sendError.value).toBe('Chat is not ready')

    composer.markSentElsewhere()

    expect(composer.sendError.value).toBe('')
    expect(composer.replyTarget.value).toBeUndefined()
  })

  it('discards a failed snapshot after the active session changes', async () => {
    const activeSessionId = shallowRef('session-1')
    const send = vi.fn(async () => {
      activeSessionId.value = 'session-2'
      throw new Error('Provider failed')
    })
    const composer = useChatComposer<string>({ activeSessionId, send })
    composer.draft.value = 'Old draft'
    composer.addAttachments('blob:old')

    await expect(composer.submit()).resolves.toBe('discarded')

    expect(composer.draft.value).toBe('')
    expect(composer.attachments.value).toEqual([])
  })

  it('clears only the reply target that matches the deleted message', () => {
    const target: ChatHistoryReplyPayload = {
      label: 'AIRI',
      message: { id: 'assistant-2', role: 'assistant', content: 'Target', slices: [], tool_results: [] },
    }
    const composer = useChatComposer({ activeSessionId: shallowRef('session-1'), send: vi.fn() })
    composer.selectReply(target)

    composer.clearReplyForMessage({ id: 'user-1', role: 'user', content: 'Earlier message' })
    expect(composer.replyTarget.value).toStrictEqual(target)

    composer.clearReplyForMessage({ id: 'assistant-2', role: 'assistant', content: 'Updated target', slices: [], tool_results: [] })
    expect(composer.replyTarget.value).toBeUndefined()
  })
})

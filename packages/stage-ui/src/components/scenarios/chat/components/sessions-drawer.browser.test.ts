import type { ChatSessionMeta } from '../../../../types/chat-session'

import { PiniaColada } from '@pinia/colada'
import { seedProfileSetting, softDeleteProfileSetting } from '@proj-airi/stage-shared/storage'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import SessionsDrawer from './sessions-drawer.vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en',
    missingWarn: false,
    fallbackWarn: false,
    messages: {
      en: {
        stage: {
          chat: {
            sessions: {
              'title': 'Chats',
              'new': 'New chat',
              'empty': 'No chats',
              'delete': 'Delete',
              'delete-short': 'Delete',
              'confirm-delete-short': 'Confirm delete',
              'more-actions': 'More actions',
              'current': 'Current',
              'cancel': 'Cancel',
              'confirm-delete': 'Delete this conversation and its messages?',
              'rename': 'Rename conversation',
              'rename-short': 'Rename',
              'rename-input': 'Conversation name',
              'rename-placeholder': 'Enter a conversation name',
              'save-rename': 'Save conversation name',
              'cancel-rename': 'Cancel renaming',
            },
          },
        },
      },
    },
  })
}

function sessionMeta(sessionId: string, title: string, updatedAt: number): ChatSessionMeta {
  return {
    sessionId,
    title,
    characterId: 'default',
    userId: 'local',
    createdAt: updatedAt,
    updatedAt,
  }
}

function createSessionsPinia() {
  const pinia = createPinia()
  // The list shows the conversations of the selected character. The card store reads the selection when it starts.
  seedProfileSetting('preferences/card.active-id', 'default')
  onTestFinished(() => softDeleteProfileSetting('preferences/card.active-id'))
  pinia.state.value = {
    'chat-session-selection': {
      activeSessionId: 'session-b',
    },
    'chat-session': {
      sessionMetas: {
        'session-a': sessionMeta('session-a', 'Chat A', 1),
        'session-b': sessionMeta('session-b', 'Chat B', 3),
        'session-c': sessionMeta('session-c', 'Chat C', 2),
      },
      sessionMessages: {
        'session-a': [],
        'session-b': [],
        'session-c': [],
      },
    },
  }
  return pinia
}

// ROOT CAUSE:
//
// From 00:00 to 04:00, `Date.now() - 4 hours` falls on the previous day.
// The row then shows "yesterday", not the clock time of the message.
//
// We fixed this by faking only `Date` at a fixed local noon. Polling timers stay real.
function useFixedNoon() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 0, 15, 12))
  return Date.now()
}

describe('sessions drawer orchestration', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('orders and labels chats by message time, not session saves', async () => {
    const now = useFixedNoon()
    const pinia = createSessionsPinia()
    const screen = await render(SessionsDrawer, {
      props: { modelValue: false },
      global: { plugins: [pinia, PiniaColada, createTestI18n()] },
    })
    const chatSession = useChatSessionStore(pinia)
    chatSession.sessionMessages['session-a'] = [
      { id: 'a', role: 'user', content: 'Hello', createdAt: now - 7_200_000 },
      { id: 'system', role: 'system', content: 'Context', createdAt: now },
    ]
    chatSession.sessionMessages['session-b'] = [
      { id: 'b', role: 'user', content: 'Earlier', createdAt: now - 14_400_000 },
    ]
    // The list shows the current character only. A chat with another character stays out of it.
    chatSession.sessionMetas['session-other'] = { ...sessionMeta('session-other', 'Chat of another character', 4), characterId: 'other' }
    chatSession.sessionMessages['session-other'] = []
    vi.spyOn(chatSession, 'loadSession').mockResolvedValue(true)
    await screen.rerender({ modelValue: true })
    await expect.element(screen.getByRole('button', { name: /^Chat A/ })).toHaveTextContent('10:00 AM')
    await expect.element(screen.getByRole('button', { name: /^Chat B/ })).toHaveTextContent('8:00 AM')
    expect(Array.from(document.querySelectorAll('.session-select')).map(button => button.textContent?.trim())).toEqual([
      expect.stringContaining('Chat A'),
      expect.stringContaining('Chat B'),
      expect.stringContaining('Chat C'),
    ])
    await chatSession.persistSessionMessages('session-b')
    expect(chatSession.sessionMetas['session-b'].updatedAt).toBeGreaterThanOrEqual(now)
    await expect.element(screen.getByRole('button', { name: /^Chat B/ })).toHaveTextContent('8:00 AM')
    expect(document.querySelector('.session-select')?.textContent).toContain('Chat A')
    chatSession.sessionMessages['session-b'].push({
      id: 'reply',
      role: 'assistant',
      content: 'Reply',
      slices: [],
      tool_results: [],
      createdAt: now - 3_600_000,
    })
    await expect.element(screen.getByRole('button', { name: /^Chat B/ })).toHaveTextContent('11:00 AM')
    expect(document.querySelector('.session-select')?.textContent).toContain('Chat B')
  })

  it('uses creation time when no conversation message has a valid date', async () => {
    const now = useFixedNoon()
    const pinia = createSessionsPinia()
    const screen = await render(SessionsDrawer, {
      props: { modelValue: false },
      global: { plugins: [pinia, PiniaColada, createTestI18n()] },
    })
    const chatSession = useChatSessionStore(pinia)
    chatSession.sessionMetas['session-a'].createdAt = now - 7_200_000
    chatSession.sessionMetas['session-a'].updatedAt = now
    chatSession.sessionMessages['session-a'] = [
      { id: 'system', role: 'system', content: 'Context', createdAt: now },
      { id: 'undated', role: 'user', content: 'No date' },
      { id: 'invalid', role: 'user', content: 'Invalid date', createdAt: Number.NaN },
    ]
    // The list shows the current character only. A chat with another character stays out of it.
    chatSession.sessionMetas['session-other'] = { ...sessionMeta('session-other', 'Chat of another character', 4), characterId: 'other' }
    chatSession.sessionMessages['session-other'] = []
    vi.spyOn(chatSession, 'loadSession').mockResolvedValue(true)
    await screen.rerender({ modelValue: true })
    await expect.element(screen.getByRole('button', { name: /^Chat A/ })).toHaveTextContent('10:00 AM')
  })

  it('renames a conversation from the session list', async () => {
    const pinia = createSessionsPinia()
    const screen = await render(SessionsDrawer, {
      props: { modelValue: false },
      global: { plugins: [pinia, PiniaColada, createTestI18n()] },
    })
    const chatSession = useChatSessionStore(pinia)
    const renameSession = vi.spyOn(chatSession, 'renameSession').mockResolvedValue(true)
    vi.spyOn(chatSession, 'loadSession').mockResolvedValue(true)

    await screen.rerender({ modelValue: true })
    await screen.getByRole('button', { name: 'More actions: Chat B' }).click()
    await screen.getByRole('menuitem', { name: 'Rename' }).click()
    const input = screen.getByRole('textbox', { name: 'Conversation name' })
    await input.fill('Project notes')
    await screen.getByRole('button', { name: 'Save conversation name' }).click()

    expect(renameSession).toHaveBeenCalledWith('session-b', 'Project notes')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743073795
  it('preserves a newer selection while active-session deletion is pending for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Deletion captured that B was active, then unconditionally selected its
    // fallback after the asynchronous leader action completed. A user choice
    // of C made during that await was therefore overwritten by stale work.
    const pinia = createSessionsPinia()

    const screen = await render(SessionsDrawer, {
      props: { modelValue: false },
      global: {
        plugins: [pinia, PiniaColada, createTestI18n()],
      },
    })
    const chatSession = useChatSessionStore(pinia)
    const chat = useChatStore(pinia)
    let resolveDelete: (() => void) | undefined
    vi.spyOn(chat, 'deleteSession').mockImplementationOnce(() => new Promise((resolve) => {
      resolveDelete = resolve
    }))
    vi.spyOn(chatSession, 'loadSession').mockResolvedValue(true)
    vi.spyOn(chatSession, 'setActiveSession').mockImplementation(async (sessionId) => {
      chatSession.activeSessionId = sessionId
    })
    await screen.rerender({ modelValue: true })

    await screen.getByRole('button', { name: 'Delete: Chat B' }).click()
    await screen.getByRole('button', { name: 'Delete', exact: true }).click()
    await vi.waitFor(() => expect(chat.deleteSession).toHaveBeenCalledWith('session-b'))

    await screen.getByRole('button', { name: /^Chat C/ }).click()
    expect(chatSession.activeSessionId).toBe('session-c')

    resolveDelete?.()
    await vi.waitFor(() => expect(chatSession.setActiveSession).toHaveBeenCalledTimes(1))

    expect(chatSession.setActiveSession).toHaveBeenLastCalledWith('session-c')
    expect(chatSession.activeSessionId).toBe('session-c')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743221030
  it('preserves a newer selection while session creation is pending for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // New-session creation awaited leader persistence, then unconditionally
    // selected its result. Session rows stay enabled during that wait, so a
    // newer row selection was overwritten when creation eventually resolved.
    const pinia = createSessionsPinia()
    const screen = await render(SessionsDrawer, {
      props: { modelValue: false },
      global: {
        plugins: [pinia, PiniaColada, createTestI18n()],
      },
    })
    const chatSession = useChatSessionStore(pinia)
    let resolveCreate: ((sessionId: string) => void) | undefined
    vi.spyOn(chatSession, 'createSession').mockImplementationOnce(() => new Promise((resolve) => {
      resolveCreate = resolve
    }))
    vi.spyOn(chatSession, 'loadSession').mockResolvedValue(true)
    vi.spyOn(chatSession, 'setActiveSession').mockImplementation(async (sessionId) => {
      chatSession.activeSessionId = sessionId
    })
    await screen.rerender({ modelValue: true })

    await screen.getByRole('button', { name: 'New chat' }).click()
    await vi.waitFor(() => expect(chatSession.createSession).toHaveBeenCalledWith('default', { setActive: false }))

    await screen.getByRole('button', { name: /^Chat C/ }).click()
    expect(chatSession.activeSessionId).toBe('session-c')

    resolveCreate?.('session-new')
    await vi.waitFor(() => expect(chatSession.setActiveSession).toHaveBeenCalledTimes(1))

    expect(chatSession.setActiveSession).toHaveBeenLastCalledWith('session-c')
    expect(chatSession.activeSessionId).toBe('session-c')
  })
})

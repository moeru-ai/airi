import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, vi } from 'vitest'

import { ConversationJournal, localChatProvider } from './memory-conversation'

const scope = { user: 'profile', character: 'first', session: 'chat' }
const body = JSON.stringify({ model: 'local-byte-chat', stream: true, messages: [{ role: 'user', content: 'I prefer jasmine tea.' }] })
const input = { generation: 'active', user: 'turn', body, text: 'I prefer jasmine tea.' }

it('replays an interrupted retirement before accepting more reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retirement-'))
  try {
    const journal = new ConversationJournal(scope, dir)
    await journal.exchange(input, new AbortController().signal, async () => body, () => 'reply')
    await journal.commit('turn', 'message', 'reply')
    await journal.retire(['message'])
    await expect(journal.reconcile(async () => {
      throw new Error('offline')
    })).rejects.toThrow('offline')
    const restarted = new ConversationJournal(scope, dir)
    const remove = vi.fn(async () => {})
    await restarted.reconcile(remove)
    await restarted.reconcile(remove)
    expect(remove).toHaveBeenCalledExactlyOnceWith(['turn'])
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('requires a completed exchange and consumes its durable receipt once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conversation-'))
  try {
    const journal = new ConversationJournal(scope, dir)
    const signal = new AbortController().signal
    expect(await journal.commit('turn', 'message', 'reply')).toBeUndefined()
    await journal.exchange(input, signal, async () => body, () => 'reply')
    expect(await journal.commit('turn', 'message', 'another')).toBeUndefined()
    expect(await journal.commit('turn', 'message', 'reply')).toMatchObject({ content: 'I prefer jasmine tea.', event: { scope, turn: 'turn' } })
    expect(await journal.commit('turn', 'message', 'reply')).toBeUndefined()
    const restarted = new ConversationJournal(scope, dir)
    await restarted.exchange(input, signal, async () => body, () => 'reply')
    await expect(restarted.commit('turn', 'message', 'reply')).rejects.toMatchObject({ code: 'EEXIST' })
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('rejects an expired request at dispatch and does not retry after cancellation', async () => {
  const journal = new ConversationJournal(scope, tmpdir())
  const controller = new AbortController()
  const send = vi.fn(() => 'reply')
  for (const invalidate of [() => journal.invalidate(), () => controller.abort()]) {
    await expect(journal.exchange(input, controller.signal, async () => {
      invalidate()
      return body
    }, send)).rejects.toThrow()
  }
  expect(send).not.toHaveBeenCalled()
})

it('sends clean chat when memory fails or the final UTF-8 envelope exceeds the local budget', async () => {
  const journal = new ConversationJournal(scope, tmpdir())
  const send = vi.fn(() => 'reply')
  const signal = new AbortController().signal
  await journal.exchange(input, signal, async () => body + '\u8336'.repeat(700), send)
  await journal.exchange(input, signal, async () => {
    throw new Error('offline')
  }, send)
  expect(send.mock.calls).toEqual([[body], [body]])
  await expect(journal.exchange({ ...input, body: body.replace('local-byte-chat', 'other') }, signal, async () => body, send)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})

it('excludes projected instructions and keeps tool or mismatched turns out of formation', async () => {
  const journal = new ConversationJournal(scope, tmpdir())
  const prepare = vi.fn(async () => body)
  const signal = new AbortController().signal
  const send = () => 'reply'
  await journal.exchange({ ...input, body: body.replace('I prefer', '[2026-01-01 12:00] I prefer').replace('tea.', 'tea.\\n[Context]\\nRuntime') }, signal, prepare, send)
  expect(prepare).toHaveBeenCalledWith(input.text, 8192)
  await journal.exchange({ ...input, text: 'unrelated' }, signal, prepare, send)
  await journal.exchange({ ...input, body: body.replace('user', 'tool') }, signal, prepare, send)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(await journal.commit(input.user, 'reply', 'reply')).toBeUndefined()
})

it('rejects malformed approval for a live test adapter before dispatch', () => {
  expect(() => localChatProvider(4500, 'invalid')).toThrow('Invalid test adapter')
  expect(() => localChatProvider(4500, '')).toThrow('Invalid test adapter')
  expect(() => localChatProvider(4500)).not.toThrow()
})

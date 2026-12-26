import type { SyncChangeSet, SyncChangesResponse, SyncMessage } from '@proj-airi/server-sdk-shared/v2'

import type { AccountSyncClient } from './client'
import type { DocumentMirrorRecord, DocumentMirrorStore } from './document-feed'
import type { SyncEngineReport, SyncKind } from './engine'

import { describe, expect, it, vi } from 'vitest'

import { MEMORY_PROTOCOL_VERSION } from '../memory-sync/protocol'
import { AccountSyncRequestError } from './client'
import { CHARACTER_MEMORIES_FEED, createDocumentSyncKind } from './document-feed'
import { SyncEngine } from './engine'

function messageOf(id: string): SyncMessage {
  return { id, chatId: 'c1', senderId: 'owner', role: 'user', content: id, attachments: [], replyToMessageId: null, extra: null, seq: 1, createdAt: 0, updatedAt: 0, deletedAt: null }
}

function changesOf(...ids: string[]): SyncChangeSet {
  return { chats: [], messages: ids.map(messageOf) }
}

function setup(pages: Array<SyncChangesResponse | Error>, extraKinds: SyncKind[] = []) {
  let cursor = 0
  let stored: readonly string[] = ['chats', ...extraKinds.map(kind => kind.key)]
  const applied: string[] = []
  const reports: SyncEngineReport[] = []
  const steps: string[] = []
  const onIncomplete = vi.fn()
  const kind: SyncKind = {
    key: 'chats',
    categories: ['chat', 'message'],
    push: vi.fn<SyncKind['push']>(async () => {
      steps.push('push')
      return { pending: 0, refused: [] }
    }),
    apply: vi.fn<SyncKind['apply']>(async (changes) => {
      steps.push('apply')
      applied.push(...changes.messages.map(message => message.id))
    }),
    reset: vi.fn<SyncKind['reset']>(async () => {
      steps.push('reset')
    }),
  }
  const readChanges = vi.fn<AccountSyncClient['readChanges']>(async () => {
    const page = pages.shift()
    if (!page)
      return { cursor, hasMore: false, changes: changesOf() }
    if (page instanceof Error)
      throw page
    return page
  })
  const engine = new SyncEngine({
    client: { readChanges },
    kinds: [kind, ...extraKinds],
    loadCursor: async () => cursor,
    saveCursor: async (_userId, next) => {
      cursor = next
    },
    loadKinds: async () => stored,
    saveKinds: async (_userId, keys) => {
      stored = keys
    },
    report: report => reports.push(report),
    onIncomplete,
    now: () => 1000,
  })
  const context = { userId: 'owner', isCurrent: () => true }
  return { engine, kind, readChanges, applied, reports, steps, onIncomplete, context, cursor: () => cursor }
}

describe('account sync engine', () => {
  it('excludes memories during a cursor reset and reads them from the start after opt-in', async () => {
    let enabled = true
    let record: DocumentMirrorRecord = { ready: true, memoryProtocol: MEMORY_PROTOCOL_VERSION, documents: {} }
    const update = vi.fn<DocumentMirrorStore['update']>(async (_feed, _owner, change) => {
      record = change(record)
    })
    const onChanged = vi.fn()
    const memories = createDocumentSyncKind({
      feed: CHARACTER_MEMORIES_FEED,
      isEnabled: () => enabled,
      store: { get: async () => record, update },
      onChanged,
    })
    const { engine, readChanges, context } = setup([
      { cursor: 5, hasMore: false, changes: changesOf() },
      new AccountSyncRequestError(409, 'SYNC_RESET_REQUIRED', 'Read from 0'),
      { cursor: 8, hasMore: false, changes: changesOf() },
      { cursor: 8, hasMore: false, changes: changesOf() },
    ], [memories])
    await engine.run(context)
    update.mockClear()
    readChanges.mockClear()

    enabled = false
    await engine.run(context)
    expect(readChanges.mock.calls[0][1]).toEqual(['chat', 'message'])
    expect(readChanges.mock.calls[1][1]).toEqual(['chat', 'message'])
    expect(update).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()

    enabled = true
    await engine.run(context)
    expect(readChanges.mock.calls[2].slice(0, 2)).toEqual([0, ['chat', 'message', 'character-memory']])

    enabled = false
    const event = { fromCursor: 8, cursor: 9, changes: { ...changesOf(), memoryErasuresChanged: true } }
    expect(await engine.handleEvent(event, context)).toBe(true)
    expect(onChanged).not.toHaveBeenCalled()
    enabled = true
    await engine.run(context)
    expect(readChanges.mock.calls[3][0]).toBe(0)
  })

  it('stops a cancelled read without an apply, a cursor advance, or a failure report', async () => {
    const { engine, readChanges, kind, cursor, reports } = setup([])
    const controller = new AbortController()
    readChanges.mockImplementationOnce(async (_since, _categories, signal) => {
      controller.abort()
      signal?.throwIfAborted()
      return { cursor: 1, hasMore: false, changes: changesOf('m1') }
    })
    const { signal } = controller
    await engine.run({ userId: 'owner', signal, isCurrent: () => !signal.aborted })
    expect(readChanges.mock.calls[0][2]).toBe(signal)
    expect(cursor()).toBe(0)
    expect(kind.apply).not.toHaveBeenCalled()
    expect(kind.push).not.toHaveBeenCalled()
    expect(reports).toEqual([{ state: 'syncing' }])
  })

  it('reads each page of the feed, saves the cursor after the device stored the page, then sends the local changes', async () => {
    const { engine, readChanges, applied, reports, steps, context, cursor } = setup([
      { cursor: 2, hasMore: true, changes: changesOf('m1', 'm2') },
      { cursor: 3, hasMore: false, changes: changesOf('m3') },
    ])

    await engine.run(context)

    expect(readChanges.mock.calls.map(([since]) => since)).toEqual([0, 2])
    expect(applied).toEqual(['m1', 'm2', 'm3'])
    expect(cursor()).toBe(3)
    // The feed comes before the push, so a deletion of another device is known before this device sends its changes.
    expect(steps).toEqual(['apply', 'apply', 'push'])
    expect(reports).toEqual([{ state: 'syncing' }, { state: 'idle', kinds: { chats: { pending: 0, refused: [] } }, lastSyncedAt: 1000 }])
  })

  it('sends no local change after a read that stopped at its page limit, and asks for another run', async () => {
    const { engine, kind, reports, onIncomplete, context, cursor } = setup(
      Array.from({ length: 200 }, (_, index) => ({ cursor: index + 1, hasMore: true, changes: changesOf() })),
    )

    await engine.run(context)

    // An unread page can hold a rename or a deletion of another device. A push now can replace it.
    expect(kind.push).not.toHaveBeenCalled()
    expect(onIncomplete).toHaveBeenCalledOnce()
    expect(cursor()).toBe(200)
    expect(reports).toEqual([{ state: 'syncing' }, { state: 'idle' }])

    // The next run reads the rest, then sends.
    await engine.run(context)
    expect(kind.push).toHaveBeenCalledOnce()
  })

  it('applies a pushed event that follows the cursor without a request', async () => {
    const { engine, readChanges, applied, context, cursor } = setup([{ cursor: 5, hasMore: false, changes: changesOf() }])
    await engine.run(context)
    readChanges.mockClear()

    expect(await engine.handleEvent({ fromCursor: 5, cursor: 6, changes: changesOf('m6') }, context)).toBe(true)

    expect(applied).toEqual(['m6'])
    expect(cursor()).toBe(6)
    expect(readChanges).not.toHaveBeenCalled()
  })

  it('asks for a run after an event with a gap or without content, and ignores an event that it already has', async () => {
    const { engine, applied, context, cursor } = setup([{ cursor: 5, hasMore: false, changes: changesOf() }])
    await engine.run(context)

    // The device missed the write from 5 to 7.
    expect(await engine.handleEvent({ fromCursor: 7, cursor: 8, changes: changesOf('m8') }, context)).toBe(false)
    // A large write pushes only its cursors.
    expect(await engine.handleEvent({ fromCursor: 5, cursor: 9 }, context)).toBe(false)
    // The feed already returned this write.
    expect(await engine.handleEvent({ fromCursor: 3, cursor: 5, changes: changesOf('m5') }, context)).toBe(true)

    expect(applied).toEqual([])
    expect(cursor()).toBe(5)
  })

  it('reports a failed run with its reason and rejects, so the runner tries again', async () => {
    const offline = setup([new TypeError('Failed to fetch')])
    await expect(offline.engine.run(offline.context)).rejects.toThrow('Failed to fetch')
    expect(offline.reports.at(-1)).toEqual({ state: 'failed', failure: 'offline' })
    expect(offline.kind.push).not.toHaveBeenCalled()

    const signedOut = setup([new AccountSyncRequestError(401, 'UNAUTHORIZED', 'Unauthorized')])
    await expect(signedOut.engine.run(signedOut.context)).rejects.toThrow()
    expect(signedOut.reports.at(-1)).toEqual({ state: 'failed', failure: 'unauthorized' })
  })

  it('reads from the start after the account refused the cursor', async () => {
    const { engine, kind, readChanges, context, cursor } = setup([{ cursor: 5, hasMore: false, changes: changesOf() }])
    await engine.run(context)
    readChanges.mockRejectedValueOnce(new AccountSyncRequestError(409, 'SYNC_RESET_REQUIRED', 'Read from 0'))

    await engine.run(context)

    expect(kind.reset).toHaveBeenCalledOnce()
    expect(readChanges.mock.calls.at(-1)?.[0]).toBe(0)
    expect(cursor()).toBe(0)
  })

  it('stops before each write after the account changed', async () => {
    let current = true
    const { engine, kind, cursor } = setup([{ cursor: 2, hasMore: false, changes: changesOf('m1') }])
    vi.mocked(kind.apply).mockImplementationOnce(async () => {
      current = false
    })

    await engine.run({ userId: 'owner', isCurrent: () => current })

    expect(cursor()).toBe(0)
    expect(kind.push).not.toHaveBeenCalled()
  })

  it('leaves a kind whose switch is off out, and reads the feed from the start when it turns on', async () => {
    let cursor = 7
    let stored: readonly string[] | undefined = ['chats', 'providers']
    let providersOn = false
    const reads: Array<[number, string[]]> = []
    const providerPush = vi.fn<SyncKind['push']>(async () => ({ pending: 0, refused: [] }))
    const chatKind: SyncKind = { key: 'chats', categories: ['chat'], push: async () => ({ pending: 0, refused: [] }), apply: async () => {}, reset: async () => {} }
    const providerKind: SyncKind = { key: 'providers', categories: ['display-model'], isEnabled: () => providersOn, push: providerPush, apply: async () => {}, reset: async () => {} }
    const engine = new SyncEngine({
      client: {
        readChanges: async (since, categories) => {
          reads.push([since, [...categories]])
          return { cursor: 9, hasMore: false, changes: changesOf() }
        },
      },
      kinds: [chatKind, providerKind],
      loadCursor: async () => cursor,
      saveCursor: async (_userId, next) => {
        cursor = next
      },
      loadKinds: async () => stored,
      saveKinds: async (_userId, kinds) => {
        stored = kinds
      },
      report: () => {},
    })
    const context = { userId: 'owner', isCurrent: () => true }

    await engine.run(context)
    expect(reads).toEqual([[7, ['chat']]])
    expect(providerPush).not.toHaveBeenCalled()
    expect(stored).toEqual(['chats'])

    providersOn = true
    await engine.run(context)
    expect(reads.at(-1)).toEqual([0, ['chat', 'display-model']])
    expect(providerPush).toHaveBeenCalledTimes(1)
    expect(stored).toEqual(['chats', 'providers'])

    await engine.run(context)
    expect(reads.at(-1)).toEqual([9, ['chat', 'display-model']])
  })
})

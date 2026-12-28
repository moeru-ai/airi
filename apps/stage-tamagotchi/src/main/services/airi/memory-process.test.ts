import type { FormationAdmission } from '@proj-airi/stage-shared/formation-contract-v1'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { expect, it, vi } from 'vitest'

import { ConversationJournal } from './memory-conversation'
import { MemoryHost } from './memory-host'
import { memoryPartition } from './memory-process'

const root = process.env.AIRI_MEMORY_TEST_ROOT
const digest = process.env.AIRI_MEMORY_TEST_SHA256
const scope = { user: 'account', character: 'card', session: 'conversation' }
const content = 'I prefer mint tea.'
const admission: FormationAdmission = {
  content,
  event: {
    scope,
    consentEpoch: 1,
    authorizationEpoch: 1,
    version: 'airi-formation/1',
    operation: 'add-1',
    turn: 'turn',
    completion: 'committed',
    mode: 'durable',
    classification: 'ordinary',
    intent: 'observe',
    userMessage: { id: 'turn', revision: 1, at: 100, contentRef: 'turn', sha256: createHash('sha256').update(content).digest('hex') },
    assistantMessage: { id: 'reply', revision: 1, at: 101 },
  },
}

it.runIf(root && digest && process.platform === 'win32' && process.arch === 'x64')('uses the verified unpacked runtime under native host ownership', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'application-'))
  const service = resolve(import.meta.dirname, '../../../../resources/memory-service.mjs')
  const installation = { root: resolve(root!), digest: digest!, profile, service }
  const { partition, settings } = memoryPartition(installation, scope, 'partition', async () => true)
  const policy = { enabled: true, formation: true, recall: false }
  const list = { type: 'list', sort: 'newest', pageSize: 25, view: 'current' } as const
  const host = new MemoryHost()
  try {
    await host.bind(partition)
    expect(await settings.read()).toBeUndefined()
    const optedIn = await host.update(host.status().generation, { ...policy, formation: false })
    expect(optedIn.state).toBe('ready')
    const initial = await host.update(optedIn.generation, policy)
    expect(initial.state).toBe('ready')
    expect(await host.committed(initial.generation, 'turn', 'reply')).toBe(false)
    partition.committed = async () => admission
    expect(await host.committed(initial.generation, 'other', 'reply')).toBe(false)
    expect(await host.committed(initial.generation, 'turn', 'reply')).toBe(true)
    await vi.waitFor(async () => {
      expect((await host.manage(initial.generation, list)).items).toHaveLength(1)
    }, { timeout: 15000, interval: 500 })
    const paused = await host.update(initial.generation, { ...policy, formation: false })
    expect(paused.state).toBe('ready')
    expect(await host.committed(paused.generation, 'turn', 'reply')).toBe(false)
    expect((await host.manage(initial.generation, list)).status).toBe('unavailable')
    const item = (await host.manage(paused.generation, list)).items?.[0]
    expect(item?.value).toContain('mint tea')
    const correct = { type: 'correct', item: item!.item, expectedRevision: item!.revision, text: 'I prefer black tea.' } as const
    expect((await host.manage(paused.generation, { ...correct, operation: 'correct' })).status).toBe('committed')
    expect((await host.manage(paused.generation, { ...correct, operation: 'stale' })).status).toBe('stale')
    const latest = (await host.manage(paused.generation, list)).items![0]!
    expect((await host.manage(paused.generation, {
      type: 'forget',
      selection: [{ item: latest.item, expectedRevision: latest.revision }],
      operation: 'erase',
    })).status).toBe('forgotten')
    expect((await host.manage(paused.generation, list)).items).toEqual([])
    const disabled = await host.update(paused.generation, { enabled: false, formation: false, recall: false })
    expect(disabled.state).toBe('disabled')
    expect((await settings.read())?.withdrawalPending).toBeUndefined()
  }
  finally {
    await host.stop()
    await rm(profile, { recursive: true, force: true })
  }
}, 90000)

it.runIf(root && digest && process.platform === 'win32' && process.arch === 'x64')('forms a completed chat and authorizes only the current local request', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'application-'))
  const service = resolve(import.meta.dirname, '../../../../resources/memory-service.mjs')
  const installation = { root: resolve(root!), digest: digest!, profile, service, port: 12345 }
  const { partition } = memoryPartition(installation, scope, 'conversation', async () => true)
  const send = vi.fn((_body: string) => 'reply')
  partition.conversation = { journal: new ConversationJournal(scope, join(profile, 'journal')), send }
  const host = new MemoryHost()
  const list = { type: 'list', sort: 'newest', pageSize: 25, view: 'current' } as const
  try {
    await host.bind(partition)
    const { generation } = await host.update(host.status().generation, { enabled: true, formation: true, recall: true })
    const chat = (user: string, text: string) => host.exchange({
      user,
      text,
      generation,
      body: JSON.stringify({ model: 'local-byte-chat', stream: true, messages: [{ role: 'user', content: text }] }),
    })
    await chat('turn', 'I prefer jasmine tea.')
    expect(await host.committed(generation, 'turn', 'assistant', 'reply')).toBe(true)
    await vi.waitFor(async () => {
      expect((await host.manage(generation, list)).items).toHaveLength(1)
    }, { timeout: 12000, interval: 500 })
    await chat('next', 'What do I prefer?')
    expect(send.mock.lastCall?.[0]).toContain('jasmine tea')
    await host.retire({ ...scope, character: 'other' }, ['turn'])
    expect((await host.manage(generation, list)).items).toHaveLength(1)
    await host.retire(scope, ['assistant'])
    expect((await host.manage(generation, list)).items).toHaveLength(0)
    await chat('after', 'What do I prefer?')
    expect(send.mock.lastCall?.[0]).not.toContain('jasmine tea')
  }
  finally {
    await host.stop()
    await rm(profile, { recursive: true, force: true })
  }
}, 60000)

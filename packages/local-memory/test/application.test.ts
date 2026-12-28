import type { Delivery, FormationAdmission, Installation, Selection } from '../src'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { available, LocalMemory } from '../src'

const scope = { user: 'account-1', character: 'card-1', session: 'conversation-1' }
const common = { scope, consentEpoch: 1, authorizationEpoch: 1 }
const content = 'I prefer mint tea.'
const query = 'What do I prefer?'
const input: FormationAdmission = {
  content,
  event: {
    ...common,
    version: 'airi-formation/1',
    operation: 'add-1',
    turn: 'turn-1',
    completion: 'committed',
    mode: 'durable',
    classification: 'ordinary',
    intent: 'observe',
    userMessage: { id: 'source', revision: 1, at: 100, contentRef: 'source', sha256: createHash('sha256').update(content).digest('hex') },
    assistantMessage: { id: 'reply', revision: 1, at: 101 },
  },
}
const list = { ...common, version: 'memory-management/1', type: 'list', sort: 'newest', view: 'current', pageSize: 10 } as const

function fixture(root: string) {
  const assets = process.env.LOCAL_MEMORY_ASSETS ?? root
  const installation: Installation = {
    mode: 'application',
    nodeExecutable: process.execPath,
    catalogRoot: root,
    assets: {
      runtime: join(assets, 'node_modules', 'onnxruntime-node'),
      model: join(assets, 'assets', 'e5-small.ort'),
      tokenizer: join(assets, 'assets', 'e5-small.utok'),
    },
  }
  const policy: Selection = { scope, epoch: 1, enabled: false, formation: true, recall: true, disclosure: true }
  const request: Delivery = {
    route: { protocol: 'chat', provider: 'test', endpoint: 'https://example.com/chat', model: 'test', tokenizer: 'bytes' },
    window: 8192,
    outputReserve: 1000,
    turn: 'turn-2',
    request: 'request-1',
    attempt: 'attempt-1',
    mode: 'deliberate',
    context: [],
    observedAt: 200,
    deadline: 0,
    query,
    body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: query }] }),
  }
  const sent: string[] = []
  const authority = {
    selection: () => policy,
    committed: () => structuredClone(input),
    confirm: () => true,
    permits: () => true,
    delivery: () => request,
    count: (_route: Delivery['route'], body: string) => new TextEncoder().encode(body).byteLength,
    dispatch: (_route: Delivery['route'], body: string) => { sent.push(body) },
  }
  return { installation, policy, request, sent, authority }
}

it('creates no storage before explicit consent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'disabled-'))
  try {
    const { installation, authority } = fixture(root)
    await expect(new LocalMemory(installation, authority).start()).rejects.toThrow('memory-disabled')
    expect(readdirSync(root)).toEqual([])
  }
  finally {
    rmSync(root, { recursive: true })
  }
})

it.runIf(available() && process.env.LOCAL_MEMORY_ASSETS)('protects committed evidence through restart, route change and forgetting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'application-'))
  const { installation, authority, policy, sent, request } = fixture(root)
  policy.enabled = true
  let memory = new LocalMemory(installation, authority)
  const recall = (attempt: string) => {
    request.attempt = attempt
    request.deadline = performance.timeOrigin + performance.now() + 150
    return memory.deliver()
  }
  try {
    await memory.start()
    await expect(memory.ingest({ ...input, event: { ...input.event, scope: { ...scope, session: 'other' } } })).rejects.toThrow('selection-changed')
    expect((await memory.ingest({ ...input, event: { ...input.event, completion: 'streaming' } })).status).toBe('rejected')
    expect((await memory.ingest({ ...input, event: { ...input.event, classification: 'sensitive' } })).status).toBe('rejected')
    const forged = 'I prefer coffee.'
    const userMessage = { ...input.event.userMessage, sha256: createHash('sha256').update(forged).digest('hex') }
    expect(await memory.ingest({ event: { ...input.event, userMessage }, content: forged })).toMatchObject({ reason: 'unverified-source' })
    expect((await memory.ingest(input)).status).toBe('queued')
    await memory.stop()
    memory = new LocalMemory(installation, authority)
    await memory.start()
    expect(await memory.formationStep()).toMatchObject({ status: 'committed' })
    const searches = await Promise.all([memory.management(list), memory.management(list)])
    expect(searches.map(result => result.status)).toEqual(['ok', 'ok'])
    const reads = await Promise.all([memory.management(list), memory.management(list), memory.management(list)])
    expect(reads.map(result => result.status)).toEqual(['ok', 'ok', 'overload'])
    const result = await memory.management(list)
    expect(result.items).toHaveLength(1)
    expect(await recall('first')).toBe('attached')
    expect(sent[0]).toContain('mint tea')
    const originalBody = request.body
    request.window = 131072
    request.body = JSON.stringify({
      model: 'test',
      messages: [{ role: 'system', content: `茶${'x'.repeat(75000)}` }, { role: 'user', content: query }],
    })
    expect(await recall('large')).toBe('attached')
    expect(sent[1]).toContain('mint tea')
    request.body = originalBody
    request.window = 8192
    await memory.stop()
    policy.formation = false
    policy.epoch++
    memory = new LocalMemory(installation, authority)
    await memory.start()
    expect(await memory.ingest(input)).toMatchObject({ reason: 'formation-paused' })
    expect(await recall('paused')).toBe('attached')
    expect(sent[2]).toContain('mint tea')
    await memory.stop()
    policy.formation = true
    policy.epoch++
    memory = new LocalMemory(installation, authority)
    await memory.start()
    authority.permits = () => false
    expect(await recall('denied')).toBe('restricted')
    authority.permits = () => true
    authority.confirm = () => false
    expect(await memory.management({ ...list, type: 'export', confirmed: true })).toMatchObject({ status: 'rejected' })
    authority.confirm = () => true
    request.window = 1010
    expect(await recall('budget')).toBe('restricted')
    request.window = 8192
    const count = authority.count
    authority.count = (route, body) => {
      request.route.model = 'changed'
      return count(route, body)
    }
    expect(await recall('race')).toBe('restricted')
    request.route.model = 'test'
    authority.count = count
    expect(await recall('budget')).toBe('restricted')
    const aborted = new AbortController()
    aborted.abort()
    expect(await memory.deliver(aborted.signal)).toBe('restricted')
    const selection = authority.selection
    authority.count = (route, body) => {
      authority.selection = () => ({ ...policy, disclosure: false })
      return count(route, body)
    }
    expect(await recall('revoke')).toBe('restricted')
    authority.selection = selection
    authority.count = count
    const item = result.items![0]
    expect((await memory.management({ ...common, version: 'memory-management/1', type: 'forget', operation: 'erase', confirmed: true, selection: [{ item: item.item, expectedRevision: item.revision }] })).status).toBe('forgotten')
    expect((await memory.management(list)).items).toHaveLength(0)
    expect(await recall('erased')).not.toBe('attached')
    expect(sent).toHaveLength(3)
    expect(await memory.reconcile({ ...common, version: 'airi-formation/1', operation: 'pause', type: 'pause' })).toMatchObject({ status: 'committed' })
  }
  finally {
    await memory.stop()
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)

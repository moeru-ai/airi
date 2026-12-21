import type { MemorySource } from './contracts'

import { Buffer } from 'node:buffer'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { platform } from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import { SubnextClient } from './client'
import { SubnextRuntime } from './native'
import { SubnextServer } from './server'

const cleanups: Array<() => Promise<unknown>> = []
const executable = resolve(import.meta.dirname, '../native/target/release', platform === 'win32' ? 'airi-subnext.exe' : 'airi-subnext')
const token = 'example-service-token-for-memory-tests-only'
const source: MemorySource = { id: 'drink', summary: 'Favorite drink', text: 'The favorite drink is tea.', scope: 'airi' }
const request = { persona: 'airi', query: 'favorite drink', budgetTokens: 2048, budgetBytes: 8192 }

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'airi-subnext-'))
  cleanups.push(() => rm(dataDirectory, { recursive: true, force: true }))
  return dataDirectory
}

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse())
    await close()
})

describe('full native Subnext integration', () => {
  it('keeps each profile and character isolated and recalls general facts', async () => {
    const runtime = new SubnextRuntime({ executable, dataDirectory: await fixture() })
    cleanups.push(async () => runtime.dispose())
    await runtime.synchronize('profile-one', [source, { ...source, id: 'general', scope: null, text: 'The favorite drink is cocoa.' }])
    const own = await runtime.recall('profile-one', request)
    expect(own.hits.some(hit => hit.id === 'drink' && hit.scope === 'own')).toBe(true)
    expect(own.hits.some(hit => hit.id === 'general' && hit.scope === 'general')).toBe(true)
    const otherCard = await runtime.recall('profile-one', { ...request, persona: 'other-card' })
    expect(otherCard.hits.every(hit => hit.id === 'general')).toBe(true)
    expect((await runtime.recall('profile-two', request)).hits).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(own))).toBeLessThanOrEqual(request.budgetBytes)
    const hit = own.hits.find(hit => hit.id === 'drink')!
    expect(hit.provenance[0]?.memoryId).toBe('drink')
    expect(await runtime.explain('profile-one', 'airi', 'own', hit.nodeId)).toContain('tea')
  })

  it('persists real containers across host restarts and forgets the final fact', async () => {
    const dataDirectory = await fixture()
    const first = new SubnextRuntime({ executable, dataDirectory })
    await first.synchronize('profile', [source])
    first.dispose()
    const restarted = new SubnextRuntime({ executable, dataDirectory })
    cleanups.push(async () => restarted.dispose())
    expect((await restarted.recall('profile', request)).hits.length).toBeGreaterThan(0)
    await restarted.synchronize('profile', [{ ...source, text: 'The favorite drink is coffee.' }])
    const updated = JSON.stringify(await restarted.recall('profile', request))
    expect(updated).toContain('coffee')
    expect(updated).not.toContain('drink is tea')
    await restarted.synchronize('profile', [])
    expect((await restarted.recall('profile', request)).hits).toEqual([])
    const profilePath = join(dataDirectory, Buffer.from('profile').toString('hex'))
    expect((await readdir(profilePath)).some(name => name.endsWith('.context'))).toBe(true)
  })

  it('fails closed when a persisted container is corrupt', async () => {
    const dataDirectory = await fixture()
    const runtime = new SubnextRuntime({ executable, dataDirectory })
    cleanups.push(async () => runtime.dispose())
    await runtime.synchronize('profile', [source])
    const store = join(dataDirectory, Buffer.from('profile').toString('hex'), `card-${Buffer.from('airi').toString('hex')}.context`)
    const manifest = join(store, 'manifest')
    const before = await readFile(manifest, 'utf8')
    await writeFile(manifest, '{')
    await expect(runtime.recall('profile', request)).rejects.toThrow('Subnext command failed')
    expect(await readFile(manifest, 'utf8')).not.toBe(before)
  })

  it('uses the same authenticated Eventa client in browser-compatible and Node runtimes', async () => {
    const server = new SubnextServer({ executable, dataDirectory: await fixture(), token, port: 0, origins: ['https://example.com'] })
    cleanups.push(() => server.close())
    const port = await server.ready()
    const client = new SubnextClient({ url: `ws://127.0.0.1:${port}`, token, profileId: 'profile' })
    cleanups.push(async () => client.dispose())
    await client.synchronize([source])
    expect((await client.recall(request)).hits.some(hit => hit.id === 'drink')).toBe(true)
    const rejected = new SubnextClient({ url: `ws://127.0.0.1:${port}`, token: 'incorrect-example-token-for-memory-tests', profileId: 'profile' })
    cleanups.push(async () => rejected.dispose())
    await expect(rejected.recall(request)).rejects.toThrow('authentication failed')
  })

  it('supports general-only recall and explain without a character persona', async () => {
    const server = new SubnextServer({ executable, dataDirectory: await fixture(), token, port: 0, origins: ['https://example.com'] })
    cleanups.push(() => server.close())
    const port = await server.ready()
    const client = new SubnextClient({ url: `ws://127.0.0.1:${port}`, token, profileId: 'profile' })
    cleanups.push(async () => client.dispose())
    await client.synchronize([source, { ...source, id: 'general', scope: null, text: 'The favorite drink is cocoa.' }])
    const generalOnly = await client.recall({ ...request, persona: null })
    expect(generalOnly.hits.length).toBeGreaterThan(0)
    expect(generalOnly.hits.every(hit => hit.id === 'general' && hit.scope === 'general')).toBe(true)
    const generalHit = generalOnly.hits[0]!
    expect(await client.explain({ persona: null, scope: 'general', nodeId: generalHit.nodeId })).toContain('cocoa')
    await expect(client.explain({ persona: null, scope: 'own', nodeId: generalHit.nodeId } as never)).rejects.toThrow()
  })

  it('rejects IPv6 loopback URLs that the IPv4-only server does not bind', () => {
    expect(() => new SubnextClient({ url: 'ws://[::1]:4467', token, profileId: 'profile' })).toThrow('Use ws://127.0.0.1, ws://localhost, or a wss:// WebSocket URL.')
  })
})

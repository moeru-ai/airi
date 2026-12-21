import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { env, platform } from 'node:process'

import { expect, it } from 'vitest'

import { SubnextRuntime } from './native'

const model = env.AIRI_SUBNEXT_SEMANTIC_MODEL

it.skipIf(!model)('recalls paraphrases with the pinned real semantic models, refreshes corrections, and removes forgotten sidecars', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'airi-semantic-test-'))
  const executable = resolve(import.meta.dirname, '../native/target/release', platform === 'win32' ? 'airi-subnext.exe' : 'airi-subnext')
  const runtime = new SubnextRuntime({ executable, dataDirectory })
  const source = { id: 'pet-location', scope: 'airi', summary: 'Resting place', text: 'The cat slept on the windowsill.' }
  const store = join(dataDirectory, Buffer.from('profile').toString('hex'), `card-${Buffer.from('airi').toString('hex')}.context`)
  const request = { persona: 'airi', query: 'Where did the kitten nap?', budgetTokens: 2048, budgetBytes: 8192 }
  try {
    await runtime.synchronize('profile', [source])
    const indexed = JSON.parse(execFileSync(executable, ['semantic-index', store], { input: JSON.stringify({ model }), encoding: 'utf8', timeout: 90_000 }))
    expect(indexed).toBeGreaterThan(0)
    expect((await stat(`${store}.semantic.npz`)).size).toBeGreaterThan(0)
    expect(JSON.stringify(await runtime.recall('profile', request))).toContain('windowsill')
    await runtime.synchronize('profile', [{ ...source, text: 'The cat slept on the porch.' }])
    const updated = JSON.stringify(await runtime.recall('profile', request))
    expect(updated).toContain('porch')
    expect(updated).not.toContain('windowsill')
    await runtime.synchronize('profile', [])
    expect((await runtime.recall('profile', request)).hits).toEqual([])
    await expect(stat(`${store}.semantic.npz`)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  finally {
    runtime.dispose()
    await rm(dataDirectory, { recursive: true, force: true })
  }
}, 120_000)

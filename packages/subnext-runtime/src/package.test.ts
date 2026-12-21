import type { Buffer } from 'node:buffer'

import process from 'node:process'

import { spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { expect, it } from 'vitest'

import { SubnextClient } from './client'

it('runs the assembled service outside the checkout with no node_modules and recalls through its native executable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'airi-package-test-'))
  const distribution = join(directory, 'runtime')
  await cp(resolve(import.meta.dirname, '../out/runtime'), distribution, { recursive: true })
  const token = 'example-packaged-service-token-for-tests-only'
  const child = spawn(process.execPath, [join(distribution, 'server/service.mjs')], {
    cwd: distribution,
    env: { ...process.env, AIRI_SUBNEXT_TOKEN: token, AIRI_SUBNEXT_ORIGINS: 'https://example.com', AIRI_SUBNEXT_PORT: '0', AIRI_SUBNEXT_DATA: join(directory, 'data') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let client: SubnextClient | undefined
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let output = ''
      const timer = setTimeout(() => reject(new Error('Packaged service startup timed out.')), 10_000)
      child.once('error', reject)
      child.once('exit', () => {
        clearTimeout(timer)
        reject(new Error('Packaged service exited before readiness.'))
      })
      child.stderr.resume()
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
        const match = output.match(/loopback port (\d+)\./u)
        if (match) {
          clearTimeout(timer)
          resolve(Number(match[1]))
        }
      })
    })
    client = new SubnextClient({ url: `ws://127.0.0.1:${port}`, token, profileId: 'packaged-profile' })
    await client.synchronize([{ id: 'drink', scope: 'airi', summary: 'Favorite tea', text: 'The favorite tea is jasmine.' }])
    expect(JSON.stringify(await client.recall({ persona: 'airi', query: 'favorite tea', budgetTokens: 2048, budgetBytes: 8192 }))).toContain('jasmine')
    const manifest = JSON.parse(await readFile(join(distribution, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ platform: process.platform, arch: process.arch })
    expect(manifest.files).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'server/service.mjs' }), expect.objectContaining({ file: 'client/client.js' })]))
  }
  finally {
    client?.dispose()
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        child.kill('SIGTERM')
      })
    }
    await rm(directory, { recursive: true, force: true })
  }
})

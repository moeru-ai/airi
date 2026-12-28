import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { memorySettings } from './memory-settings'

it('serializes changes and preserves a pending withdrawal across a fresh reader', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'policy-'))
  const scope = { user: 'one', character: 'card', session: 'session' }
  try {
    const settings = memorySettings(directory)
    expect(await settings.read()).toBeUndefined()
    const policy = { enabled: false, formation: false, recall: false }
    await Promise.all([
      settings.save(scope, { ...policy, enabled: true }),
      settings.save(scope, policy, 'withdraw-1'),
    ])
    expect(await memorySettings(directory).read()).toEqual({ version: 1, scope, policy, withdrawalPending: 'withdraw-1' })
    await writeFile(join(directory, 'policy.json'), '{')
    expect(await memorySettings(directory).read()).toBeUndefined()
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
})

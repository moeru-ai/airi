import { Buffer } from 'node:buffer'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { MemoryOwner } from '../src/client'
import { migrate } from '../src/migrations'
import { catalogRoot, context, fact, scope, slot } from './fixtures'

function checkDisk(directory: string, canary: string) {
  for (const name of readdirSync(directory)) {
    if (/\.(?:sqlite(?:-wal|-shm)?|fixture|dpapi)$/u.test(name)) {
      const bytes = readFileSync(join(directory, name))
      expect(bytes.includes(canary)).toBe(false)
      expect(bytes.includes(Buffer.from(canary, 'utf16le'))).toBe(false)
    }
  }
}

describe('persistent memory', () => {
  it('migrates v1 on disk and reopens idempotently', async () => {
    const owner = slot()
    try {
      const temp = new DatabaseSync(join(owner.directory, 'migration-control.sqlite'))
      migrate(temp, 1)
      expect(temp.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      temp.close()
      const up = new DatabaseSync(join(owner.directory, 'migration-control.sqlite'))
      migrate(up)
      migrate(up)
      expect(up.prepare('PRAGMA user_version').get()?.user_version).toBe(11)
      expect(up.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      up.close()
    }
    finally {
      await owner.stop()
    }
  })

  it('writes idempotently, corrects at the half-open boundary and rebuilds eligible FTS', async () => {
    const memory = slot()
    try {
      expect(existsSync(join(memory.directory, 'memory.sqlite'))).toBe(false)
      await memory.start()
      const previous = fact('station', 'The quartz station holds copper.')
      const current = fact('station', 'The quartz station holds titanium.', { expected: 1, at: 200 })
      const first = await memory.write(scope, previous)
      expect(await memory.write(scope, previous)).toEqual(first)
      await expect(memory.write(scope, { ...previous, at: 101 })).rejects.toThrow('operation-id-reused')
      expect((await memory.write(scope, current)).revision).toBe(2)
      expect((await memory.recall(context(), { query: 'station copper' })).status).toBe('no-relevant-evidence')
      expect((await memory.recall(context(), { query: 'station copper', asOf: 199 })).status).toBe('attachable')
      expect((await memory.recall(context(), { query: 'station copper', asOf: 200 })).status).toBe('no-relevant-evidence')
      expect(await memory.audit(true)).toMatchObject({ items: 1, projections: 1, projectionErrors: 0, foreignKeyErrors: 0, integrity: 'ok' })
    }
    finally {
      await memory.stop()
    }
  })

  it('requires explicit scope promotion and refuses another character by default', async () => {
    const memory = slot()
    const other = { ...scope, character: 'synthetic-other' }
    const revision = fact('instrument', 'The cobalt telescope tracks fictional moons.')
    try {
      await memory.write(scope, revision)
      expect((await memory.recall(context({ scope: other }), { query: 'cobalt telescope' })).status).toBe('no-relevant-evidence')
      await expect(memory.write(scope, revision, { promote: true })).rejects.toThrow('promotion-not-authorized')
      await memory.changePolicy(true)
      await memory.write(scope, revision, { promote: true })
      expect((await memory.recall(context({ scope: other, global: true }), { query: 'cobalt telescope' })).status).toBe('attachable')
      await memory.changePolicy(false)
      expect((await memory.recall(context({ scope: other, global: true }), { query: 'cobalt telescope' })).status).toBe('restricted')
    }
    finally {
      await memory.stop()
    }
  })

  it('seals a sensitive canary, excludes derivatives and applies deletion after backup restore', async () => {
    const memory = slot({ keyMode: 'windows-current-user' })
    const canary = 'Violet-Canary-Synthetic-2731'
    const sensitive = fact('sealed', canary, { classification: 'sensitive' })
    const ordinary = fact('removable', 'The turquoise backpack contains a barometer.')
    try {
      await memory.write(scope, sensitive)
      expect((await memory.readLocal(scope, 'sealed'))?.source.text).toBe(canary)
      expect((await memory.recall(context(), { query: canary })).status).toBe('no-relevant-evidence')
      await memory.write(scope, ordinary)
      await memory.backup('backup-before')
      checkDisk(memory.directory, canary)
      const audit = await memory.audit(true)
      expect(audit.items).toBe(2)
      expect(audit.projections).toBe(1)
      expect(audit.vectors).toBe(0)
      await memory.forget(scope, 'removable')
      await memory.forget(scope, 'sealed')
      await memory.restore('backup-before')
      expect(await memory.readLocal(scope, 'sealed')).toBeUndefined()
      expect((await memory.recall(context(), { query: 'turquoise backpack' })).status).toBe('no-relevant-evidence')
      await expect(memory.write(scope, fact('reimport', ordinary.source.text))).rejects.toThrow('memory-suppressed')
      expect(await memory.audit()).toMatchObject({ items: 0, deletions: 2, foreignKeyErrors: 0 })
      checkDisk(memory.directory, canary)
    }
    finally {
      await memory.stop()
    }
  })

  it('reopens durable state and rolls back a worker crash inside an uncommitted transaction', async () => {
    const name = `development-reopen-${crypto.randomUUID()}`
    const first = new MemoryOwner(name, { catalogRoot, keyMode: 'development', faults: true })
    try {
      await first.write(scope, fact('stable', 'A violet semaphore remains visible.'))
      await expect(first.write(scope, fact('interrupted', 'An aborted call left no residue.'), { fault: 'transaction-crash' })).rejects.toThrow('worker-unavailable')
      await first.start()
      expect(await first.audit()).toMatchObject({ items: 1, projections: 1, integrity: 'ok' })
    }
    finally {
      await first.stop()
    }
    const second = new MemoryOwner(name, { catalogRoot, keyMode: 'development' })
    try {
      await second.start()
      expect((await second.recall(context(), { query: 'violet semaphore' })).status).toBe('attachable')
    }
    finally {
      await second.stop()
    }
  })
})

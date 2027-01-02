import type { RecallContext, Revision, Scope } from '../src/contracts'

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll } from 'vitest'

import { MemoryOwner } from '../src/client'
import { monotonicNow } from '../src/protocol'

export const catalogRoot = mkdtempSync(join(tmpdir(), 'memory-'))
afterAll(() => rmSync(catalogRoot, { recursive: true, force: true }))

export const scope: Scope = { user: 'synthetic-user', character: 'synthetic-character' }

export function slot(options: Omit<ConstructorParameters<typeof MemoryOwner>[1], 'catalogRoot'> = {}) {
  return new MemoryOwner(`development-${randomUUID()}`, { catalogRoot, keyMode: 'development', ...options })
}

export function fact(item: string, quote: string, options: Partial<Revision> = {}): Revision {
  const at = options.at ?? 100
  const expected = options.expected ?? 0
  return {
    operation: `${item}-operation-${expected}`,
    item,
    kind: 'fact',
    classification: 'ordinary',
    at,
    expected,
    source: { event: `${item}-event-${expected}`, session: 'synthetic-session', turn: 'synthetic-turn', at, text: quote },
    quote: [0, quote.length],
    ...options,
  }
}

export function context(patch: Partial<RecallContext> = {}): RecallContext {
  return {
    scope,
    global: false,
    session: 'synthetic-session',
    turn: 'synthetic-turn',
    request: randomUUID(),
    attempt: randomUUID(),
    route: { protocol: 'chat', provider: 'synthetic-provider', model: 'synthetic-wire-v1', endpoint: 'https://example.com/v1/chat/completions', tokenizer: 'synthetic-utf8-v1' },
    deadline: monotonicNow() + 150,
    ...patch,
  }
}

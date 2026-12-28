import { describe, expect, it } from 'vitest'

import { context, fact, scope, slot } from './fixtures'

describe('source-backed recall', () => {
  it('proves one explicit connecting edge and grounded terminal claim, and rejects ambiguous identity', async () => {
    const memory = slot()
    const via = 'participated-in' as const
    const flagship = 'Asha worked on the Zenith robotics project.'
    const terminal = 'Asha prefers Rust for embedded projects.'
    try {
      await memory.write(scope, fact('edge', flagship, {
        kind: 'relationship',
        entities: [
          { id: 'asha', name: 'Asha', aliases: [], span: [0, 4] },
          { id: 'zenith', name: 'Zenith', aliases: [], span: [19, 25] },
        ],
        relations: [{ from: 'asha', to: 'zenith', predicate: via, span: [0, flagship.length] }],
      }))
      await memory.write(scope, fact('preference', terminal, {
        entities: [{ id: 'asha', name: 'Asha', aliases: [], span: [0, 4] }],
        claim: { subject: 'asha', predicate: 'programming language', polarity: 'positive' },
      }))
      const input = { query: 'What language does the person on Zenith prefer?', association: { anchor: 'Zenith', via, terminal: 'programming language' } }
      const result = await memory.recall(context(), input)
      expect(result.status).toBe('attachable')
      if (result.status === 'attachable')
        expect(result.evidence).toMatchObject([{ terminal: { quote: terminal, revision: 1 }, connection: { quote: flagship, revision: 1 } }])
      await memory.write(scope, fact('edge-two', 'Mina worked on the Zenith robotics project.', {
        kind: 'relationship',
        entities: [
          { id: 'mina', name: 'Mina', aliases: [], span: [0, 4] },
          { id: 'zenith', name: 'Zenith', aliases: [], span: [19, 25] },
        ],
        relations: [{ from: 'mina', to: 'zenith', predicate: via, span: [0, flagship.length] }],
      }))
      expect((await memory.recall(context(), input)).status).toBe('ambiguous')
    }
    finally {
      await memory.stop()
    }
  })

  it.each(['fts-hold', 'interpret-hold', 'hydrate-hold', 'serialize-hold'] as const)(
    'releases the caller and replaces the owner after %s',
    async (fault) => {
      const memory = slot({ faults: true })
      try {
        await memory.write(scope, fact('practice', 'The amber bicycle uses a synthetic bell.'))
        const generation = memory.health().generation
        const began = performance.now()
        expect((await memory.recall(context(), { query: 'amber bicycle' }, undefined, fault)).status).toBe('deadline')
        const callerMs = performance.now() - began
        await expect.poll(() => memory.health().generation, { timeout: 2500 }).toBeGreaterThan(generation)
        await memory.start()
        expect(callerMs).toBeLessThanOrEqual(150)
        expect(performance.now() - began).toBeLessThan(2500)
        expect((await memory.recall(context(), { query: 'amber bicycle' })).status).toBe('attachable')
        const timeline = memory.health().timeline
        const phases = timeline.map(row => row.phase)
        expect(phases).toContain('caller-continued')
        expect(phases).toContain('owner-exit-confirmed')
      }
      finally {
        await memory.stop()
      }
    },
  )

  it('fences overlapping recall when a route mutation or abort invalidates the attempt', async () => {
    const memory = slot({ faults: true })
    try {
      await memory.write(scope, fact('practice', 'The amber bicycle uses a synthetic bell.'))
      const request = { query: 'amber bicycle' }
      const generation = memory.health().generation
      const controller = new AbortController()
      const active = memory.recall(context(), request, controller.signal, 'interpret-hold')
      expect((await memory.recall(context(), request)).status).toBe('overload')
      controller.abort()
      expect((await active).status).toBe('cancelled')
      await expect.poll(() => memory.health().generation, { timeout: 2500 }).toBeGreaterThan(generation)
      await memory.start()
      const stale = memory.recall(context(), request, undefined, 'serialize-hold')
      const mutation = memory.changeRoute()
      expect((await stale).status).toBe('route-invalidation')
      await mutation
      expect((await memory.recall(context(), request)).status).toBe('attachable')
    }
    finally {
      await memory.stop()
    }
  })
})

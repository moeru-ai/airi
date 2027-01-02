import type { Recall, Revision } from '../src/contracts'
import type { Embedder } from '../src/vectors'

import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it, vi } from 'vitest'

import { envelopeHash } from '../src/egress'
import { extractAssertion, matchesPreferenceType } from '../src/formation-extraction'
// eslint-disable-next-line no-restricted-syntax -- Use the pinned native ESM entry and its declaration.
import { captureFormation, loadProfile, recallV5 } from '../src/intelligence-profile.mjs'
import { planM3Recall } from '../src/m3-intent'
import { Store } from '../src/store'
import { dimensions } from '../src/vectors'
import { context, fact, scope, slot } from './fixtures'

function check() {}

const embedder: Embedder = {
  async embed(text) {
    const vector = new Float32Array(dimensions)
    vector[/cobalt|azure/iu.test(text) ? 0 : 1] = 1
    return vector
  },
  async close() {},
}

function request(store: Store, query: string, at = 300, protocol: 'chat' | 'responses' = 'chat'): Recall {
  const route = { ...context().route, protocol, endpoint: `https://example.com/v1/${protocol === 'chat' ? 'chat/completions' : 'responses'}` }
  const field = protocol === 'chat' ? 'messages' : 'input'
  return {
    authority: { ...context({ route }), ...store.state() },
    query,
    v5: {
      queryId: 'synthetic-m3-query',
      now: at,
      observedAt: at,
      roles: { speaker: scope.user },
      context: [],
      m3: { version: 'm3/1', mode: 'automatic' },
      captureBody: JSON.stringify({ model: route.model, [field]: [{ role: 'user', content: query }] }),
    },
  }
}

function named(item: string, text: string, names: [string, string][], options: Partial<Revision> = {}): Revision {
  return fact(item, text, {
    entities: names.map(([id, name]) => ({ id, name, aliases: [], span: [text.indexOf(name), text.indexOf(name) + name.length] })),
    ...options,
  })
}

function episode(item: string, text: string, at: number, identity = 'cedar-review'): Revision {
  const record = named(item, text, [['synthetic-user', 'I'], [identity, 'Cedar Review']], { at, kind: 'episode' })
  record.source.roles = { speaker: scope.user }
  record.episode = { eventIdentity: identity, participants: [scope.user], sequence: [record.quote] }
  return record
}

describe('m3 intent and revision retrieval', () => {
  it('recognizes contextual goals and asks for a grounded deliberate reference', () => {
    const store = new Store(slot().directory, 1, 'development')
    try {
      expect(planM3Recall(request(store, 'Let\'s resume my project.'))).toEqual({ intent: 'contextual', lookup: 'What is my project?' })
      expect(planM3Recall(request(store, 'Hi, how are you?'))).toEqual({ intent: 'none' })
      expect(planM3Recall(request(store, 'Forget my project.'))).toEqual({ intent: 'mutation' })
      expect(planM3Recall(request(store, 'Let\'s prepare for my usual pottery session.'))).toEqual({ intent: 'contextual', lookup: 'What do I prefer for pottery?' })
      const input = request(store, 'What was the name of that project?')
      expect(planM3Recall(input)).toEqual({ intent: 'deliberate', clarify: true })
      input.v5!.context.push({ id: 'synthetic-prior', text: 'My project is Cedar Atlas.', observedAt: 250, roles: { speaker: scope.user } })
      expect(planM3Recall(input)).toEqual({ intent: 'deliberate', lookup: 'What do you remember about My project is Cedar Atlas.?' })
      input.v5!.context.push({ id: 'synthetic-prior-2', text: 'My project is Sage Orbit.', observedAt: 260, roles: { speaker: scope.user } })
      expect(planM3Recall(input)).toEqual({ intent: 'deliberate', clarify: true })
      for (const query of ['मुझे क्या पसंद है?', 'আমি কী পছন্দ করি?', 'mujhe kya pasand hai?', '私は何が好きですか？'])
        expect(planM3Recall(request(store, query))).toEqual({ intent: 'deliberate', lookup: 'What do I prefer?' })
    }
    finally {
      store.close()
    }
  })

  it('distinguishes preference objects from modifiers and rejects long numeric identifiers', () => {
    expect(matchesPreferenceType('acoustic guitar', 'instrument')).toBe(true)
    expect(matchesPreferenceType('coffee mugs', 'drink')).toBe(false)
    expect(matchesPreferenceType('pineapples', 'apples')).toBe(false)
    expect(extractAssertion('For course 1234, I prefer ink.')).toBeUndefined()
    expect(extractAssertion('For course 123, I prefer ink.')).toMatchObject({ qualifier: 'course 123' })
    expect(extractAssertion('I only prefer ink for course 123.')).toMatchObject({ qualifier: 'course 123', clarification: true })
  })

  it('forms dated event identities only from explicit source assertions', () => {
    expect(extractAssertion('During Cedar Review on 2026-02-03, I started the draft.')).toMatchObject({
      registeredEpisode: { identity: 'Cedar Review on 2026-02-03', date: '2026-02-03', completed: false },
    })
    expect(extractAssertion('During Cedar Review on 2026-02-03, I finished the draft.')).toMatchObject({
      registeredEpisode: { identity: 'Cedar Review on 2026-02-03', date: '2026-02-03', completed: true },
    })
    expect(extractAssertion('During Cedar Review yesterday, I started the draft.')).toBeUndefined()
    expect(extractAssertion('During Cedar Review on 2026-02-03, I recorded the password.')).toBeUndefined()
    expect(extractAssertion('During Cedar Review on 2026-02-03, I recorded 123456.')).toBeUndefined()
  })

  it('returns a verified mixed-script alias with its own exact source span', async () => {
    const store = new Store(slot().directory, 1, 'development')
    try {
      const text = 'Nila Sen (নীলা সেন) uses a wooden frame.'
      const record = named('alias', text, [['nila', 'Nila Sen']])
      record.entities![0].aliases = ['নীলা সেন']
      await store.write(scope, record)
      const aliases = store.catalog(request(store, 'নীলা সেন'), embedder, check).aliases('নীলা সেন')
      expect(aliases).toEqual([expect.objectContaining({ id: 'nila', form: 'নীলা সেন', start: text.indexOf('নীলা সেন') })])
    }
    finally {
      store.close()
    }
  })

  it('retires incompatible vectors and rebuilds current evidence before history without reviving forgotten items', async () => {
    const directory = slot().directory
    let store = new Store(directory, 1, 'development')
    try {
      await store.write(scope, fact('color', 'I prefer cobalt.'), embedder)
      await store.write(scope, fact('color', 'I prefer amber.', { at: 200, expected: 1 }), embedder)
      await store.write(scope, fact('other', 'I prefer tea.'), embedder)
      store.forget(scope, 'other')
      store.close()
      const db = new DatabaseSync(join(directory, 'memory.sqlite'))
      const old = 'e5-small-int8/4d24e2bc/compact-unigram/06d49a51/tok128/i8-cosine-v1'
      db.prepare('INSERT INTO vector_profile VALUES (?, 384)').run(old)
      db.prepare('UPDATE vectors SET profile = ?').run(old)
      db.close()
      store = new Store(directory, 2, 'development')
      expect(store.audit().vectors).toBe(0)
      expect(await store.historyIndexStep(scope, embedder, check)).toBe(true)
      const input = request(store, 'amber')
      const matches = await store.catalog(input, embedder, check).search('dense', { lane: 'active', text: input.query, asOf: 300, topK: 3 }, undefined, check)
      expect(matches).toEqual([expect.objectContaining({ id: 'color', revision: 2 })])
      expect(await store.historyIndexStep(scope, embedder, check)).toBe(true)
      expect(await store.historyIndexStep(scope, embedder, check)).toBe(false)
      expect(store.audit().vectors).toBe(2)
    }
    finally {
      store.close()
    }
  })

  it('retrieves retained historical dense revisions across correction, restart and forget', async () => {
    const directory = slot().directory
    let store = new Store(directory, 1, 'development')
    try {
      await store.write(scope, fact('color', 'I prefer cobalt.'), embedder)
      await store.write(scope, fact('color', 'I prefer amber.', { at: 200, expected: 1 }), embedder)
      const search = (lane: 'active' | 'historical', at: number) => {
        const input = request(store, 'azure', at)
        return store.catalog(input, embedder, check).search('dense', { lane, text: input.query, asOf: at, topK: 1 }, undefined, check)
      }
      expect(await search('historical', 150)).toEqual([expect.objectContaining({ id: 'color', revision: 1, validFrom: 100, validTo: 200, score: 1 })])
      expect(await search('historical', 200)).toEqual([])
      expect(await search('active', 300)).toEqual([expect.objectContaining({ id: 'color', revision: 2 })])
      store.close()
      store = new Store(directory, 2, 'development')
      expect(await search('historical', 150)).toEqual([expect.objectContaining({ id: 'color', revision: 1 })])
      store.forget(scope, 'color')
      expect(await search('historical', 150)).toEqual([])
      expect(store.audit()).toMatchObject({ integrity: 'ok', vectors: 0 })
    }
    finally {
      store.close()
    }
  })

  it('enforces ordinary-only revision vectors in the catalog', async () => {
    const directory = slot().directory
    const store = new Store(directory, 1, 'development')
    try {
      await store.write(scope, fact('private', 'A private assertion.', { classification: 'sensitive' }), embedder)
      expect(store.audit().vectors).toBe(0)
    }
    finally {
      store.close()
    }
    const db = new DatabaseSync(join(directory, 'memory.sqlite'), { enableForeignKeyConstraints: true })
    try {
      const revision = db.prepare('SELECT id FROM revisions').get()!
      const profile = db.prepare('SELECT name FROM vector_profile').get()!
      expect(() => db.prepare('INSERT INTO vectors VALUES (?, ?, ?, ?)').run(revision.id, profile.name, new Uint8Array(dimensions), 1)).toThrow('ineligible-vector-revision')
    }
    finally {
      db.close()
    }
  })

  it('composes only exact registered event revisions and rejects competing event identities', async () => {
    const store = new Store(slot().directory, 1, 'development')
    try {
      await store.write(scope, episode('begin', 'I started Cedar Review by checking the draft.', 100))
      await store.write(scope, episode('end', 'I finished Cedar Review and filed the draft.', 200))
      const query = 'What happened during Cedar Review?'
      const result = store.registeredEpisodeRecall(request(store, query), 'Cedar Review', check)
      expect(result).toMatchObject({ status: 'attachable', evidence: [
        { terminal: { item: 'begin', revision: 1, temporal: { observedAt: 100 } } },
        { terminal: { item: 'end', revision: 1, temporal: { observedAt: 200 } } },
      ] })
      expect(store.registeredEpisodeRecall(request(store, query), 'Review', check)).toBeUndefined()
      await store.write(scope, episode('other', 'I began Cedar Review for the next release.', 250, 'cedar-review-next'))
      expect(store.registeredEpisodeRecall(request(store, query), 'Cedar Review', check)).toEqual({ status: 'ambiguous' })
      store.forget(scope, 'other')
      store.forget(scope, 'begin')
      expect(store.registeredEpisodeRecall(request(store, query), 'Cedar Review', check)).toEqual({ status: 'no-relevant-evidence' })
      expect(store.catalog(request(store, query), embedder, check).read('end')).toMatchObject({ id: 'end', revision: 1 })
    }
    finally {
      store.close()
    }
  })

  it('counts and binds registered evidence on chat, responses and native Gemini captures', async () => {
    const store = new Store(slot().directory, 1, 'development')
    try {
      await store.write(scope, episode('begin', 'I started Cedar Review by checking the draft.', 100))
      await store.write(scope, episode('end', 'I finished Cedar Review and filed the draft.', 200))
      const tokenizer = loadProfile()
      const native = request(store, 'What happened during Cedar Review?')
      const route = native.authority.route
      route.protocol = 'gemini'
      route.endpoint = `https://example.com/v1beta/models/${route.model}:streamGenerateContent?alt=sse`
      const turn = { role: 'user', parts: [{ text: native.query }] }
      const generationConfig = { temperature: 0.3 }
      const original = JSON.stringify({ contents: [turn], generationConfig })
      native.v5!.captureBody = original
      const evidence = store.registeredEpisodeRecall(native, 'Cedar Review', check)
      const capture = () => captureFormation(native, evidence!, tokenizer, check, true, 'episode')
      const reply = capture()
      expect(reply.status).toBe('attachable')
      if (reply.status === 'attachable') {
        const body = JSON.parse(reply.capture!.body)
        expect(body.generationConfig).toEqual(generationConfig)
        expect(body).not.toHaveProperty('model')
        expect(body.contents).toHaveLength(1)
        expect(body.contents[0].parts[0].text).toContain('checking the draft')
        expect(body.contents[0].parts.slice(1)).toEqual(turn.parts)
        native.v5!.captureBody = reply.capture!.body
        expect(capture).toThrow('counting_failed')
        native.v5!.captureBody = original
        route.model = 'different'
        expect(capture).toThrow('counting_failed')
      }
      for (const protocol of ['chat', 'responses'] as const) {
        const input = request(store, 'What happened during Cedar Review?', 300, protocol)
        const field = protocol === 'chat' ? 'messages' : 'input'
        input.v5!.captureBody = JSON.stringify({ model: input.authority.route.model, [field]: [
          { role: 'system', content: 'x'.repeat(20_000) },
          { role: 'user', content: `[2026-02-03 09:15] ${input.query}\n[Context]\n- system:airi-runtime-prompt: Keep the current stage controls.` },
        ] })
        const result = store.registeredEpisodeRecall(input, 'Cedar Review', check)
        expect(result?.status).toBe('attachable')
        const captured = captureFormation(input, result!, tokenizer, check, true, 'episode')
        expect(captured.status).toBe('attachable')
        if (captured.status === 'attachable') {
          expect(captured.capture?.tokenizer).toBe('synthetic-utf8-v1')
          expect(captured.capture?.baseDigest).toBe(envelopeHash(input.v5!.captureBody!))
          expect(captured.capture?.totalTokens).toBe(Buffer.byteLength(captured.capture!.body))
          expect(captured.capture?.body).toContain('checking the draft')
          expect(captured.capture?.body).toContain('filed the draft')
          expect(captured.capture?.body).toContain('Keep the current stage controls.')
          expect(captured.capture?.body).toContain('x'.repeat(20_000))
        }
        input.v5!.captureBody = JSON.stringify({ model: input.authority.route.model, [field]: [
          { role: 'user', content: `${input.query}\n[Context]\n- system:unknown: unrelated projection` },
        ] })
        expect(() => captureFormation(input, result!, tokenizer, check, true, 'episode')).toThrow('counting_failed')
      }
    }
    finally {
      store.close()
    }
  })

  it('grounds a teaching association without inferring mentorship', async () => {
    const store = new Store(slot().directory, 1, 'development', true)
    try {
      await store.write(scope, named('lesson', 'Mina Ross taught Ivo Lane pottery.', [['mina', 'Mina Ross'], ['ivo', 'Ivo Lane']]), embedder)
      await store.write(scope, named('recommendation', 'Mina Ross recommended a clay cutter.', [['mina', 'Mina Ross']]), embedder)
      const tokenizer = loadProfile()
      const search = (query: string) => {
        const input = request(store, query)
        return recallV5(input, store.catalog(input, embedder, check), check, check, tokenizer, true)
      }
      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now())
      try {
        const instructor = await search('What did Ivo Lane\'s instructor recommend?')
        expect(instructor, JSON.stringify(instructor.trace)).toMatchObject({ status: 'attachable', evidence: [
          { terminal: { item: 'recommendation', revision: 1 }, connection: { item: 'lesson', revision: 1 } },
        ] })
        expect((await search('What did Ivo Lane\'s mentor recommend?')).status).toBe('no-relevant-evidence')
      }
      finally {
        clock.mockRestore()
      }
    }
    finally {
      store.close()
    }
  })
})

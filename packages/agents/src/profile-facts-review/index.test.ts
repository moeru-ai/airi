import type { ProfileFact } from '@proj-airi/chat-importers'

import type { GenerateText } from '../generate-text'

import { describe, expect, it, vi } from 'vitest'

import { applyProfileFactsChanges, createProfileFactsReviewAgent, parseProfileFactsChanges } from '.'

const facts: ProfileFact[] = [
  { category: 'interests', text: 'The user likes long walks.', evidence: 'The user said "I walk each morning".', date: '2026-03-01' },
  { category: 'interests', text: 'Languages' },
  { category: 'interests', text: 'Rust', date: '2026-03-02', evidence: 'The user listed the stack. Date: [2026-03-02].' },
  { category: 'interests', text: 'Go' },
  { category: 'other', text: 'The user said this in March.' },
  { category: 'other', text: 'I hope this helps!' },
]
const all = new Set(facts.map((_, index) => index))

describe('parseProfileFactsChanges', () => {
  it('reads a JSON array of changes, also inside a Markdown code fence', () => {
    expect(parseProfileFactsChanges('[]')).toEqual([])
    expect(parseProfileFactsChanges('```json\n[{"from":[1,2],"text":"The user writes Rust.","category":"interests","evidence":[2]},{"from":[5],"text":null}]\n```')).toEqual([
      { from: [1, 2], text: 'The user writes Rust.', category: 'interests', evidence: [2] },
      { from: [5], text: null },
    ])
  })

  it('rejects a reply that is no list of changes', () => {
    expect(() => parseProfileFactsChanges('No change is needed.')).toThrow()
    expect(() => parseProfileFactsChanges('[{"from":[],"text":"The user writes Rust."}]')).toThrow()
    expect(() => parseProfileFactsChanges('[{"from":[1.5],"text":null}]')).toThrow()
    expect(() => parseProfileFactsChanges('[{"from":[1],"text":"The user writes Rust.","category":"work"}]')).toThrow()
  })
})

describe('applyProfileFactsChanges', () => {
  it('joins facts at the place of the first one, with their evidence and the last day', () => {
    const result = applyProfileFactsChanges(facts, [
      { from: [3, 1, 2, 4], text: ' The user writes Rust and Go. ', evidence: [4] },
      { from: [5], text: null },
    ], all)

    expect(result.changed).toBe(2)
    expect(result.facts).toEqual([
      facts[0],
      { category: 'interests', text: 'The user writes Rust and Go.', evidence: 'The user listed the stack. Date: [2026-03-02].\nThe user said this in March.', date: '2026-03-02' },
    ])
  })

  it('gives the category of the change, and keeps a fact without evidence free of it', () => {
    const result = applyProfileFactsChanges(facts, [{ from: [5], text: 'The user thanks the assistant often.', category: 'instructions' }], all)

    expect(result.facts[5]).toEqual({ category: 'instructions', text: 'The user thanks the assistant often.' })
  })

  it('leaves out a change with an unknown index, an index of an earlier change, or an empty text', () => {
    const result = applyProfileFactsChanges(facts, [
      { from: [1, 2], text: 'The user writes Rust.' },
      { from: [2, 3], text: 'The user writes Rust and Go.' },
      { from: [5, 6], text: null },
      { from: [4], text: '  ' },
      { from: [0], text: null },
    ], new Set([1, 2, 3, 4, 5]))

    expect(result.changed).toBe(1)
    expect(result.facts.map(fact => fact.text)).toEqual(['The user likes long walks.', 'The user writes Rust.', 'Go', 'The user said this in March.', 'I hope this helps!'])
  })
})

describe('createProfileFactsReviewAgent', () => {
  it('sends the facts with their indexes in requests of the given size, and applies the changes of each', async () => {
    const generateText = vi.fn<GenerateText>(async (conversation) => {
      const turn = conversation.turns[1]
      const text = turn?.type === 'user' && turn.content[0]?.type === 'text' ? turn.content[0].text : ''
      return text.includes('"i":1') ? '[{"from":[1,2,3],"text":"The user writes Rust and Go."}]' : '[{"from":[5],"text":null}]'
    })
    const agent = createProfileFactsReviewAgent({ generateText, factsPerRequest: 4 })

    const result = await agent.review(facts, new AbortController().signal)

    expect(generateText).toHaveBeenCalledTimes(2)
    expect(generateText.mock.calls[0]?.[0]).toMatchObject({ turns: [{ type: 'system' }, { type: 'user', content: [{ text: expect.stringContaining('{"i":0,"c":"interests","t":"The user likes long walks.","e":"The user said \\"I walk each morning\\"."}') }] }] })
    expect(result.changed).toBe(2)
    expect(result.facts.map(fact => fact.text)).toEqual(['The user likes long walks.', 'The user writes Rust and Go.', 'The user said this in March.'])
  })

  it('keeps the facts of a failed request, and drops a change that names a fact of another request', async () => {
    const generateText = vi.fn<GenerateText>()
      .mockResolvedValueOnce('This is no JSON.')
      .mockResolvedValueOnce('[{"from":[5],"text":null},{"from":[0,4],"text":"The user walks in March."}]')
    const agent = createProfileFactsReviewAgent({ generateText, factsPerRequest: 4 })

    const result = await agent.review(facts, new AbortController().signal)

    expect(result.changed).toBe(1)
    expect(result.facts).toEqual(facts.slice(0, 5))
  })

  it('rejects when every request fails, and makes no request for an empty list', async () => {
    const generateText = vi.fn<GenerateText>(async () => {
      throw new Error('The provider is down.')
    })
    const agent = createProfileFactsReviewAgent({ generateText })

    await expect(agent.review(facts, new AbortController().signal)).rejects.toThrow('The provider is down.')
    await expect(agent.review([], new AbortController().signal)).resolves.toEqual({ facts: [], changed: 0 })
    expect(generateText).toHaveBeenCalledTimes(1)
  })

  it('rejects when the signal aborts during the requests', async () => {
    const controller = new AbortController()
    const generateText = vi.fn<GenerateText>(async () => {
      controller.abort()
      return '[]'
    })
    const agent = createProfileFactsReviewAgent({ generateText })

    await expect(agent.review(facts, controller.signal)).rejects.toThrow()
  })
})

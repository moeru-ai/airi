import type { Conversation } from '@proj-airi/core-agent'

import type { MemoryEntry } from '../../types/memory'

import { ConversationCompact, estimateContextTokenUsage, measureContextBudget, resolveContextTokenBudget } from '@proj-airi/core-agent'
import { describe, expect, it, vi } from 'vitest'

import { createMemorySearchTool, memoryIndexBudget, projectMemoryIndex, SEARCH_MEMORY_TOOL_NAME } from '.'

function entries(count: number): MemoryEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `entry-${String(index).padStart(4, '0')}`,
    description: `Reading list item ${index}. 阅读笔记。`,
    body: `Detailed note ${index}.`,
    updatedAt: index,
    persona: 'reader',
  }))
}

const drawing: MemoryEntry = { id: 'drawing', description: '绘图计划', body: '图纸更新到下周一交。', updatedAt: 1, persona: 'reader' }
const general: MemoryEntry = { id: 'general', description: '周末安排', body: '周六休息。', updatedAt: 2 }
const hidden: MemoryEntry = { ...drawing, id: 'other', persona: 'writer' }

describe('memory index', () => {
  it('excludes paused facts from the prompt and search even with an unfiltered snapshot', async () => {
    const source = [{ ...drawing, disabled: true }, { ...general, disabled: true }]
    expect(projectMemoryIndex(source, 'reader')).toBe('')
    const search = await createMemorySearchTool(() => source, 'reader')
    expect(JSON.parse(String(await search.execute({ query: '', afterId: null }, { callId: 'search' })))).toEqual({ entries: [], nextAfterId: null })
  })

  it('omits invalid cursors from the index and still pages through valid entries', async () => {
    const source = [{ ...drawing, id: 'z'.repeat(65) }, { ...drawing, id: '图纸' }, general]
    expect(projectMemoryIndex(source, 'reader')).toBe(projectMemoryIndex([general], 'reader'))
    const search = await createMemorySearchTool(() => source, 'reader')
    const page = await search.execute({ query: '', afterId: null }, { callId: 'search' })
    expect(JSON.parse(String(page))).toMatchObject({ entries: [{ id: general.id }], nextAfterId: null })
  })

  it('keeps storage order and exact section costs when the whole index fits', () => {
    const source = [general, hidden, drawing, ...entries(1)]
    const full = 'Your own:\n- drawing: 绘图计划\n- entry-0000: Reading list item 0. 阅读笔记。\nGeneral:\n- general: 周末安排'
    const bytes = new TextEncoder().encode(full).byteLength
    expect(projectMemoryIndex(source, 'reader', { maxBytes: bytes, query: '周末' })).toBe(full)
    expect(projectMemoryIndex(source, 'reader', { maxBytes: bytes - 1 })).toContain(SEARCH_MEMORY_TOOL_NAME)
    expect(projectMemoryIndex([hidden], 'reader')).toBe('')
  })

  it('prefers a matching fact and recent edits on overflow without sending bodies or other cards', () => {
    const source = [hidden, drawing, ...entries(100), general]
    const index = projectMemoryIndex(source, 'reader', { query: '图纸什么时候交？', maxBytes: 230 })
    expect(index).toContain('- drawing: 绘图计划')
    expect(index).toContain('- entry-0099: Reading list item 99. 阅读笔记。')
    expect(index).not.toContain('entry-0000')
    expect(index).not.toContain('下周一')
    expect(index).not.toContain('- other:')
    expect(index).toContain(SEARCH_MEMORY_TOOL_NAME)
    expect(new TextEncoder().encode(index).byteLength).toBeLessThanOrEqual(230)
  })

  it('limits the share of the input budget after output and safety reserves', () => {
    expect(memoryIndexBudget()).toBe(8192)
    expect(memoryIndexBudget(1_000_000)).toBe(8192)
    expect(memoryIndexBudget(8192, 1024)).toBeLessThan(memoryIndexBudget(16384, 1024))
    expect(memoryIndexBudget(8192, 1024, 4096)).toBeLessThan(memoryIndexBudget(8192, 1024))
    const tiny = projectMemoryIndex(entries(100), 'reader', { maxBytes: memoryIndexBudget(512) })
    expect(tiny).toContain(SEARCH_MEMORY_TOOL_NAME)
    expect(measureContextBudget(tiny).totalBytes).toBeLessThanOrEqual(128)
  })

  it.each([10, 100, 1000])('bounds the system index with %i memories and finds an omitted id by body', async (count) => {
    const source = entries(count)
    const index = projectMemoryIndex(source, 'reader')
    expect(measureContextBudget(index).totalBytes).toBeLessThanOrEqual(8192)
    if (count === 1000) {
      expect(index).not.toContain('entry-0000')
      expect(index).toContain(SEARCH_MEMORY_TOOL_NAME)
    }
    else {
      expect(index).toContain('entry-0000')
      expect(index).not.toContain(SEARCH_MEMORY_TOOL_NAME)
    }
    const search = await createMemorySearchTool(() => source, 'reader')
    const result = await search.execute({ query: 'DETAILED NOTE 0.', afterId: null }, { callId: 'lookup' })
    expect(result).toContain('entry-0000')
    expect(result).not.toContain('Detailed note')
  })
})

describe('memory search', () => {
  it('checks the live selection and card on every call, including direct cursor requests', async () => {
    let source = [drawing, general, hidden]
    const search = await createMemorySearchTool(() => source, 'reader')
    const call = { callId: 'lookup' }
    const first = await search.execute({ query: '', afterId: null }, call)
    expect(first).toContain('"scope":"general"')
    expect(first).toContain('"scope":"own"')
    expect(first).not.toContain('other')
    source = [hidden]
    expect(await search.execute({ query: '图纸', afterId: 'zzz' }, call)).toBe('{"entries":[],"nextAfterId":null}')
    expect(await search.execute({ query: '', afterId: null, persona: 'writer' }, call)).toContain('Give a query')
  })

  it('pages through all ids despite an oversized import and a removed cursor entry', async () => {
    let source = [...entries(1000), { ...drawing, id: 'zzz', description: '会'.repeat(4000) }]
    const expected = source.map(entry => entry.id).sort().reverse()
    const search = await createMemorySearchTool(() => source, 'reader')
    const found: string[] = []
    let afterId: string | null = null
    do {
      const result: unknown = await search.execute({ query: '', afterId }, { callId: 'page' })
      expect(measureContextBudget(result).totalBytes).toBeLessThanOrEqual(4096)
      const page: { entries: { id: string }[], nextAfterId: string | null } = JSON.parse(String(result))
      expect(page.entries.length).toBeGreaterThan(0)
      found.push(...page.entries.map(entry => entry.id))
      afterId = page.nextAfterId
      expect(found.length).toBeLessThanOrEqual(expected.length)
      source = source.filter(entry => entry.id !== afterId)
    } while (afterId)
    expect(found).toEqual(expected)
  })
})

describe('memory index and Compact', () => {
  it.each(['off', 'synchronous', 'background'] as const)('preserves a bounded index in %s mode', async (mode) => {
    const contextWindowTokens = 8192
    const limits = resolveContextTokenBudget({ contextWindowTokens })
    const index = projectMemoryIndex([...entries(1000), drawing], 'reader', { maxBytes: memoryIndexBudget(contextWindowTokens), query: '图纸' })
    const source: Conversation = { turns: [
      { type: 'system', id: 'identity', authority: 'system', content: [{ type: 'text', text: index }] },
      { type: 'user', id: 'user', content: [{ type: 'text', text: 'Keep this message.' }] },
      { type: 'assistant', id: 'answer', status: 'completed', rounds: ['old', 'recent'].map(id => ({
        id,
        content: [{ type: 'text', text: id === 'old' ? 'long '.repeat(8000) : 'Recent answer.' }],
        toolInvocations: [],
        projectionIssues: [],
      })) },
    ] }
    const compact = new ConversationCompact({ softLimitBytes: 256 * 1024, retainRounds: 1 })
    compact.setMode(mode)
    const tokens = (value: Conversation) => estimateContextTokenUsage(value, {
      model: 'fixture',
      providerId: 'fixture',
      contextWindowTokens,
      outputReserveTokens: limits.outputReserveTokens,
    })
    const target = {
      scope: 'fixture',
      summarize: vi.fn(async () => 'Earlier notes.'),
      measureContextBytes: (value: Conversation) => measureContextBudget(value).totalBytes,
      measureContextTokens: tokens,
      estimateContextTokens: tokens,
      tokenSoftLimit: limits.inputBudgetTokens,
    }
    const first = await compact.prepare(source, target)
    expect(first.turns[0]).toEqual(source.turns[0])
    expect(index).toContain('drawing')
    expect(index).toContain(SEARCH_MEMORY_TOOL_NAME)
    if (mode === 'off') {
      expect(first).toEqual(source)
      expect(target.summarize).not.toHaveBeenCalled()
      return
    }
    if (mode === 'background')
      expect(JSON.stringify(first)).toContain('long '.repeat(8000))
    await vi.waitFor(async () => {
      const projected = await compact.prepare(source, target)
      expect(projected.turns[0]).toEqual(source.turns[0])
      expect(JSON.stringify(projected)).toContain('Earlier notes.')
      expect(tokens(projected).inputTokens).toBeLessThan(tokens(source).inputTokens)
    })
  })
})

import type { AutoApprovalCard } from '../../../shared/eventa/terminal-approval'

import { describe, expect, it, vi } from 'vitest'

import { resolveAutoReviewRoute, runAutoApprovalReview } from './auto-approval-review-run'

const card: AutoApprovalCard = { lane: 'terminal', cwd: '.', command: 'rm a', reviewClass: 'delete' }

describe('runAutoApprovalReview', () => {
  it('throws when consciousness is not configured', async () => {
    await expect(runAutoApprovalReview({
      request: { sessionId: 's', stage: 'fast', card },
      signal: new AbortController().signal,
      consciousnessConfigured: false,
      messages: [],
      generateText: vi.fn(),
    })).rejects.toThrow('configured consciousness model')
  })

  it('throws when the invoke signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('grant ended'))
    await expect(runAutoApprovalReview({
      request: { sessionId: 's', stage: 'fast', card },
      signal: controller.signal,
      consciousnessConfigured: true,
      messages: [],
      generateText: vi.fn(),
    })).rejects.toThrow('grant ended')
  })

  it('passes the abort signal into generateText', async () => {
    const generateText = vi.fn((_conversation, signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    }))
    const controller = new AbortController()
    const pending = runAutoApprovalReview({
      request: { sessionId: 's', stage: 'fast', card },
      signal: controller.signal,
      consciousnessConfigured: true,
      messages: [{ role: 'user', content: 'Delete tmp.log' }],
      generateText,
    })
    controller.abort(new Error('grant ended'))
    await expect(pending).rejects.toThrow('grant ended')
    expect(generateText).toHaveBeenCalledWith(expect.anything(), controller.signal)
  })
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4963489404
describe('resolveAutoReviewRoute (Issue #3853)', () => {
  const original = { provider: 'fixture-provider', model: 'fixture-model' }
  function activeBinding() {
    return {
      providerId: original.provider,
      model: original.model,
      guard: {
        contextDispatch: { scope: 'local-fixture', assertCurrent: vi.fn() },
        assertProvider: vi.fn(async () => {}),
      },
    }
  }

  it('uses the live task binding without account fallback and rechecks it before dispatch', () => {
    let current = original
    const defaults = vi.fn(() => ({ provider: 'not-the-task-provider', model: 'default-model' }))
    const { selection, guard } = resolveAutoReviewRoute(activeBinding(), () => current, defaults)
    expect(selection).toEqual(original)
    expect(defaults).not.toHaveBeenCalled()
    current = { ...original, model: 'new-fixture-model' }
    expect(() => guard?.contextDispatch.assertCurrent()).toThrow('changed before Auto review')
  })

  it.each([
    undefined,
    { ...original, provider: 'other-fixture-provider' },
    { ...original, model: 'other-fixture-model' },
  ])('refuses a missing or different session selection without fallback: %j', (selection) => {
    const fallback = vi.fn(() => original)
    expect(() => resolveAutoReviewRoute(activeBinding(), () => selection, fallback)).toThrow('changed before Auto review')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('refuses a settled binding, while an ordinary review retains its default', () => {
    const binding = activeBinding()
    binding.guard.contextDispatch.assertCurrent.mockImplementation(() => {
      throw new Error('Fixture request settled')
    })
    const defaults = vi.fn(() => original)
    expect(() => resolveAutoReviewRoute(binding, () => original, defaults)).toThrow('Fixture request settled')
    expect(defaults).not.toHaveBeenCalled()
    expect(resolveAutoReviewRoute(undefined, () => undefined, defaults)).toEqual({ selection: original })
  })
})

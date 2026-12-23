import { describe, expect, it } from 'vitest'

import { createSentryBeforeSend, isAbortError, SENTRY_PROJECTS, sharedSentryOptions } from './sentry'

function makeExceptionEvent(type: string, filename: string, lineno: number, colno = 1) {
  return {
    exception: {
      values: [{
        type,
        stacktrace: {
          frames: [{ filename, lineno, colno, function: 'tick' }],
        },
      }],
    },
  }
}

describe('sharedSentryOptions', () => {
  it('removes the session integrations and keeps the others', () => {
    const defaults = ['InboundFilters', 'BrowserSession', 'MainProcessSession', 'Breadcrumbs'].map(name => ({ name }))

    expect(sharedSentryOptions.integrations(defaults)).toEqual([{ name: 'InboundFilters' }, { name: 'Breadcrumbs' }])
  })

  it('drops console breadcrumbs and keeps the others', () => {
    const click = { category: 'ui.click' }

    expect(sharedSentryOptions.beforeBreadcrumb({ category: 'console' })).toBeNull()
    expect(sharedSentryOptions.beforeBreadcrumb(click)).toBe(click)
  })
})

describe('shared Sentry budget guard', () => {
  it('configures bounded per-surface sample rates', () => {
    expect(SENTRY_PROJECTS.desktop.sampleRate).toBeGreaterThan(0)
    expect(SENTRY_PROJECTS.desktop.sampleRate).toBeLessThan(1)
    expect(SENTRY_PROJECTS.web.sampleRate).toBe(1)
    expect(SENTRY_PROJECTS.mobile.sampleRate).toBe(1)
  })

  it('drops events when consent is disabled', () => {
    let enabled = false
    const beforeSend = createSentryBeforeSend(() => enabled)
    const event = makeExceptionEvent('TypeError', 'app.js', 10)

    expect(beforeSend(event)).toBeNull()
    enabled = true
    expect(beforeSend(event)).toBe(event)
  })

  it('drops standard AbortError and caller-classified expected errors', () => {
    class ExpectedSetupError extends Error {}
    const beforeSend = createSentryBeforeSend(() => true, {
      isExpectedError: error => error instanceof ExpectedSetupError,
    })
    const abortError = new DOMException('cancelled', 'AbortError')
    const setupError = new ExpectedSetupError('missing config')
    const realError = new TypeError('unexpected')

    expect(isAbortError(abortError)).toBe(true)
    expect(beforeSend({ message: 'abort' }, { originalException: abortError })).toBeNull()
    expect(beforeSend({ message: 'setup' }, { originalException: setupError })).toBeNull()
    expect(beforeSend({ message: 'real' }, { originalException: realError })).toEqual({ message: 'real' })
  })

  it('suppresses rapid duplicate bursts from the same exception site within the cooldown window', () => {
    let clock = 1_000
    const beforeSend = createSentryBeforeSend(() => true, {
      duplicateCooldownMs: 60_000,
      now: () => clock,
    })

    const first = makeExceptionEvent('TypeError', 'animator.ts', 45)
    const duplicate = makeExceptionEvent('TypeError', 'animator.ts', 45)
    const differentLine = makeExceptionEvent('TypeError', 'animator.ts', 52)

    expect(beforeSend(first)).toBe(first)
    clock += 100
    expect(beforeSend(duplicate)).toBeNull()
    expect(beforeSend(differentLine)).toBe(differentLine)
    // A minified bundle puts many sites on one line. The column keeps them apart.
    const differentColumn = makeExceptionEvent('TypeError', 'animator.ts', 45, 80)
    expect(beforeSend(differentColumn)).toBe(differentColumn)

    clock += 60_000
    expect(beforeSend(duplicate)).toBe(duplicate)
  })

  it('enforces sliding-window rate limits and per-session total cap', () => {
    let clock = 0
    const beforeSend = createSentryBeforeSend(() => true, {
      maxPerWindow: 2,
      windowMs: 10_000,
      maxPerSession: 3,
      now: () => clock,
    })

    expect(beforeSend(makeExceptionEvent('Error', 'a.ts', 1))).not.toBeNull()
    expect(beforeSend(makeExceptionEvent('Error', 'a.ts', 2))).not.toBeNull()
    // Third event in the same window is dropped.
    expect(beforeSend(makeExceptionEvent('Error', 'a.ts', 3))).toBeNull()

    // Advancing past the window allows one more event up to the session cap.
    clock += 10_001
    expect(beforeSend(makeExceptionEvent('Error', 'a.ts', 4))).not.toBeNull()
    // Session cap (3) reached; advancing time no longer admits more events.
    clock += 20_000
    expect(beforeSend(makeExceptionEvent('Error', 'a.ts', 5))).toBeNull()
  })
})

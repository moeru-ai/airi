import type { ErrorReportingAdapter, ErrorReportingAdapterOptions } from './error-reporting'

import { ChatSetupError } from '@proj-airi/core-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'

import {
  captureErrorReport,
  readCachedErrorReportingEnabled,
  setErrorReportingEnabled,
  setErrorReportingUser,
  startErrorReporting,
} from './error-reporting'

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('error reporting', () => {
  it('keeps reports off before storage opens when no start saved the switch', () => {
    expect(readCachedErrorReportingEnabled()).toBe(false)
  })


  it('queues Vue and bootstrap errors until the adapter loads, then applies them and filters expected errors', async () => {
    // Only an official release build sends error reports. An installed app on the official server is one.
    vi.stubEnv('DEV', false)
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let consent = true
    let resolveAdapter!: (adapter: ErrorReportingAdapter) => void
    let options!: ErrorReportingAdapterOptions
    const adapter = { captureException: vi.fn(), setUser: vi.fn(), setEnabled: vi.fn() }
    const app = createApp({})

    startErrorReporting(app, () => consent, (loaderOptions) => {
      options = loaderOptions
      return new Promise(resolve => resolveAdapter = resolve)
    })
    const boom = new Error('boom')
    const bootFailure = new Error('storage open failed')
    const setupError = new ChatSetupError('Configure a transcription provider')
    const abortError = new DOMException('aborted', 'AbortError')

    app.config.errorHandler?.(boom, null, 'setup function')
    app.config.errorHandler?.(setupError, null, 'native event handler')
    app.config.errorHandler?.(abortError, null, 'native event handler')
    captureErrorReport(bootFailure, { phase: 'storage-bootstrap' })
    setErrorReportingUser('user-1')
    setErrorReportingEnabled(true)
    expect(readCachedErrorReportingEnabled()).toBe(true)

    resolveAdapter(adapter)
    await vi.waitFor(() => expect(adapter.captureException).toHaveBeenCalledTimes(2))
    expect(adapter.captureException).toHaveBeenNthCalledWith(1, boom, { contexts: { vue: { componentName: undefined, lifecycleHook: 'setup function' } } })
    expect(adapter.captureException).toHaveBeenNthCalledWith(2, bootFailure, { contexts: { bootstrap: { phase: 'storage-bootstrap' } } })
    expect(adapter.setUser).toHaveBeenCalledWith({ id: 'user-1' })
    expect(adapter.setEnabled).toHaveBeenCalledWith(true)
    expect(console.error).toHaveBeenCalledWith(boom)

    const event = { message: 'report' }
    expect(options.beforeSend(event)).toBe(event)
    expect(options.beforeSend(event, { originalException: setupError })).toBeNull()
    expect(options.beforeSend(event, { originalException: abortError })).toBeNull()
    consent = false
    expect(options.beforeSend(event)).toBeNull()

    setErrorReportingEnabled(false)
    expect(readCachedErrorReportingEnabled()).toBe(false)

    setErrorReportingUser(null)
    expect(adapter.setUser).toHaveBeenLastCalledWith(null)
  })

  it('does not start on a web page outside the hosted domains', () => {
    // The test page runs on a local host, which the AIRI team does not host.
    vi.stubEnv('DEV', false)
    const loader = vi.fn()

    startErrorReporting(createApp({}), () => true, loader)

    expect(loader).not.toHaveBeenCalled()
  })
})

import type { SentryEventHintLike } from '@proj-airi/stage-shared/analytics/sentry'
import type { App } from 'vue'

import { errorMessageFrom } from '@moeru/std'
import { ChatSetupError } from '@proj-airi/core-agent'
import { getAppDeployment, isUnhostedWebPage } from '@proj-airi/stage-shared'
import { createSentryBeforeSend, isAbortError } from '@proj-airi/stage-shared/analytics/sentry'

const cachedConsentStorageKey = 'airi:telemetry:error-reporting-enabled'

/**
 * Reads the analytics switch that the last start saved, before the profile storage opens.
 * Without a saved value, reports stay off, so a user who turned analytics off is never reported before storage opens.
 */
export function readCachedErrorReportingEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(cachedConsentStorageKey) === 'true'
  }
  catch {
    // A page without storage access has no saved switch.
    return false
  }
}

/** Mirrors the analytics switch to synchronous storage so early boot errors follow the user's last choice. */
export function writeCachedErrorReportingEnabled(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(cachedConsentStorageKey, String(enabled))
  }
  catch {
    // Ignore storage quota or private-mode write failures.
  }
}

function isExpectedNonCrashError(error: unknown): boolean {
  return isAbortError(error) || error instanceof ChatSetupError
}

/**
 * Provider contract behind error reports. Each app implements it with the Sentry SDK of its platform, after `init`.
 *
 * Use the functions of the SDK directly: `captureException` and `setUser` of every Sentry SDK fit this shape.
 */
export interface ErrorReportingAdapter {
  /**
   * Structured extra contexts attached to the report (for example `vue` component metadata or `bootstrap` phase).
   */
  captureException: (error: unknown, context?: { contexts: Record<string, Record<string, unknown>> }) => unknown
  setUser: (user: { id: string } | null) => void
  /** Hears each change of the analytics switch. Desktop sends it to main, which sends every report. */
  setEnabled?: (enabled: boolean) => void
}

/** What an app needs to start its Sentry SDK. */
export interface ErrorReportingAdapterOptions {
  /** Whether reports are on now. A native crash handler that skips `beforeSend` reads it once, at start. */
  isEnabled: () => boolean
  /** The `beforeSend` option. It reads the switch and enforces session/burst rate limits for each event. */
  beforeSend: <TEvent>(event: TEvent, hint?: SentryEventHintLike) => TEvent | null
}

/** Starts the Sentry SDK of one app. Load it with a dynamic import, so the SDK stays out of the main chunk. */
export type ErrorReportingAdapterLoader = (options: ErrorReportingAdapterOptions) => Promise<ErrorReportingAdapter>

/** Errors that arrive before the SDK chunk loads. Older errors are dropped. */
const maxPendingErrors = 20

/**
 * Owns error reporting for one JavaScript runtime.
 *
 * The analytics lifecycle in `./index` calls `setUser` and `setEnabled`, so error reports follow the same switch and
 * the same AIRI user as product events. The values that arrive before the adapter loads are applied when it loads.
 */
class ErrorReporting {
  private adapter: ErrorReportingAdapter | undefined
  private enabled: boolean | undefined
  private userId: string | null = null
  private readonly pendingErrors: Array<{ error: unknown, contexts: Record<string, Record<string, unknown>> }> = []

  start(app: App, isEnabled: () => boolean, loader: ErrorReportingAdapterLoader): void {
    // Error reports carry page addresses and server errors. A self-hosted deployment, and a web page outside the
    // hosted domains, keep them.
    if (import.meta.env.DEV || getAppDeployment() === 'self-hosted' || isUnhostedWebPage())
      return

    this.installVueErrorHandler(app)
    const beforeSend = createSentryBeforeSend(isEnabled, {
      isExpectedError: isExpectedNonCrashError,
    })
    void loader({ isEnabled, beforeSend })
      .then(adapter => this.attach(adapter))
      .catch(error => console.warn('[error-reporting] Cannot start the SDK:', errorMessageFrom(error)))
  }

  capture(error: unknown, contexts: Record<string, Record<string, unknown>>): void {
    if (isExpectedNonCrashError(error))
      return

    if (this.adapter) {
      this.adapter.captureException(error, { contexts })
      return
    }

    if (this.pendingErrors.length === maxPendingErrors)
      this.pendingErrors.shift()
    this.pendingErrors.push({ error, contexts })
  }

  setUser(userId: string | null): void {
    this.userId = userId
    this.adapter?.setUser(userId ? { id: userId } : null)
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    writeCachedErrorReportingEnabled(enabled)
    this.adapter?.setEnabled?.(enabled)
  }

  private attach(adapter: ErrorReportingAdapter): void {
    this.adapter = adapter
    if (this.userId)
      adapter.setUser({ id: this.userId })
    if (this.enabled !== undefined)
      adapter.setEnabled?.(this.enabled)
    for (const { error, contexts } of this.pendingErrors.splice(0))
      adapter.captureException(error, { contexts })
  }

  /**
   * Reports errors that Vue catches. Vue logs them and does not rethrow them, so the SDK global handlers never see
   * them. The handler keeps the console output, as Vue prints the error only when no handler is set.
   */
  private installVueErrorHandler(app: App): void {
    const previous = app.config.errorHandler
    app.config.errorHandler = (error, instance, lifecycleHook) => {
      const vue = { componentName: instance?.$options.name ?? instance?.$options.__name, lifecycleHook }
      this.capture(error, { vue })

      if (previous)
        previous(error, instance, lifecycleHook)
      else
        console.error(error)
    }
  }
}

const errorReporting = new ErrorReporting()

/**
 * Starts error reports in a build with analytics. Call it before storage bootstrap and before `mount`.
 *
 * `isEnabled` reads the analytics switch. An app without settings passes `() => true`.
 */
export function startErrorReporting(app: App, isEnabled: () => boolean, loader: ErrorReportingAdapterLoader): void {
  errorReporting.start(app, isEnabled, loader)
}

/** Captures a startup or lifecycle failure that occurs outside Vue's error handler (for example storage bootstrap). */
export function captureErrorReport(error: unknown, context: Record<string, unknown> = {}): void {
  errorReporting.capture(error, { bootstrap: context })
}

/** Sets the AIRI user of later reports. `null` clears it after logout. */
export function setErrorReportingUser(userId: string | null): void {
  errorReporting.setUser(userId)
}

/** Sends a change of the analytics switch to the adapter. */
export function setErrorReportingEnabled(enabled: boolean): void {
  errorReporting.setEnabled(enabled)
}

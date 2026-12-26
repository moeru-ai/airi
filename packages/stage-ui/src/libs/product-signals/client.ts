import type { AboutBuildInfo } from '../../components/scenarios/about/types'

/**
 * Request headers that carry the current analytics identity of each provider to the API.
 *
 * The API reads them at checkout and forwards each id to the server sink of the same
 * provider, so the payment joins the browser visit. Each provider owns its header names.
 */
export type AnalyticsIdentityHeaders = Readonly<Record<string, string>>

/** Provider-neutral delivery options for one product event. */
export interface AnalyticsCaptureOptions {
  /** Selects an unload-safe delivery method before document navigation. */
  beforeNavigation?: boolean
}

/** Provider contract behind the product analytics facade. */
export interface AnalyticsAdapter {
  capture: (name: string, properties: object, options?: AnalyticsCaptureOptions) => boolean
  /** Returns the identity headers of this provider, or `null` while capture is off. */
  getIdentityHeaders: () => AnalyticsIdentityHeaders | null
  identify: (userId: string) => void
  registerBuildInfo: (buildInfo: AboutBuildInfo) => void
  /** Registers or clears the active feature flag keys attached as a session super property. */
  registerFeatureFlags: (flags: readonly string[] | null) => void
  resetIdentity: () => void
  setCaptureEnabled: (enabled: boolean) => boolean
}

/** Initial state given to an asynchronously loaded analytics provider. */
export interface AnalyticsAdapterOptions {
  enabled: boolean
  /**
   * Account that owns the first events. Null starts anonymous.
   * The adapter applies it before its SDK sends the first automatic event.
   */
  userId: string | null
}

/** Loads one analytics provider adapter. */
export type AnalyticsAdapterLoader = (options: AnalyticsAdapterOptions) => Promise<AnalyticsAdapter>

type PendingOperation
  = | { kind: 'capture', name: string, properties: object, options?: AnalyticsCaptureOptions }
    | { kind: 'identify', userId: string }
    | { kind: 'register-build-info', buildInfo: AboutBuildInfo }
    | { kind: 'reset-identity' }
    | { kind: 'set-capture-enabled', enabled: boolean }

type LoadState = 'idle' | 'loading' | 'ready' | 'unavailable'

/**
 * Owns an optional provider lifecycle and keeps provider loading outside the
 * static application graph.
 *
 * Calls use a bounded queue in two phases:
 * - Identity hold: `holdForIdentity` ran and `resolveIdentity` did not. The provider does not load,
 *   so its SDK sends nothing. The queued events later go out under the resolved account.
 * - Loading: the provider import is in flight. The queued calls replay in order.
 */
export class AnalyticsClient {
  private adapter: AnalyticsAdapter | undefined
  private captureEnabled = false
  private identityPending = false
  /** Account of the latest identity call. A provider that loads later starts with it. */
  private userId: string | null = null
  /** Latest resolved active feature flags (`null` before resolution or after reset). */
  private featureFlags: readonly string[] | null = null
  private loadPromise: Promise<boolean> | undefined
  private loadState: LoadState = 'idle'
  private readonly pendingOperations: PendingOperation[] = []

  constructor(private readonly loader: AnalyticsAdapterLoader) {}

  ensureInitialized(enabled: boolean): boolean {
    this.captureEnabled = enabled
    if (!enabled || this.loadState === 'unavailable')
      return false

    if (this.loadState === 'idle' && !this.identityPending)
      void this.load()

    return true
  }

  /** Delays the provider and its events until {@link resolveIdentity} names the first identity. */
  holdForIdentity(): void {
    if (this.loadState === 'idle')
      this.identityPending = true
  }

  /** Ends the identity hold. A null `userId` confirms an anonymous start. */
  resolveIdentity(userId: string | null): void {
    if (!this.identityPending) {
      // A page captured an event before the hold, so the provider started without it.
      // The restored account then arrives as a normal identity change.
      if (userId)
        this.identify(userId)
      return
    }

    this.identityPending = false
    this.userId = userId
    if (this.captureEnabled) {
      void this.load()
      return
    }
    // Consent ended during the hold. The held events must not reach a provider later.
    this.pendingOperations.length = 0
  }

  syncCapture(enabled: boolean): boolean {
    this.captureEnabled = enabled
    if (this.adapter)
      return this.adapter.setCaptureEnabled(enabled)

    if (this.loadState === 'loading') {
      this.enqueue({ kind: 'set-capture-enabled', enabled })
      return enabled
    }

    if (!enabled) {
      this.dropPendingCaptures()
      return false
    }

    return this.ensureInitialized(true)
  }

  registerBuildInfo(buildInfo: AboutBuildInfo): void {
    if (this.adapter)
      this.adapter.registerBuildInfo(buildInfo)
    else if (this.isQueueing())
      this.enqueue({ kind: 'register-build-info', buildInfo })
  }

  /**
   * Stores the latest resolved active feature flags and forwards them to the active adapter.
   * Passing `null` clears the super property (for example during an account transition).
   * When capture is disabled and the adapter has not loaded, nothing is sent or loaded.
   */
  registerFeatureFlags(flags: readonly string[] | null): void {
    const normalized = flags ? [...new Set(flags)].sort() : null
    this.featureFlags = normalized
    if (this.adapter)
      this.adapter.registerFeatureFlags(normalized)
  }

  identify(userId: string): void {
    this.userId = userId
    if (this.adapter)
      this.adapter.identify(userId)
    else if (this.loadState === 'loading')
      this.enqueue({ kind: 'identify', userId })
  }

  resetIdentity(): void {
    this.userId = null
    if (this.adapter)
      this.adapter.resetIdentity()
    else if (this.loadState === 'loading')
      this.enqueue({ kind: 'reset-identity' })
  }

  getIdentityHeaders(): AnalyticsIdentityHeaders | null {
    return this.adapter?.getIdentityHeaders() ?? null
  }

  capture(name: string, properties: object, options?: AnalyticsCaptureOptions): boolean {
    if (!this.captureEnabled)
      return false

    if (this.adapter)
      return this.adapter.capture(name, properties, options)

    if (this.isQueueing()) {
      this.enqueue({ kind: 'capture', name, properties, options })
      return true
    }

    return false
  }

  private isQueueing(): boolean {
    return this.loadState === 'loading' || (this.loadState === 'idle' && this.identityPending)
  }

  private dropPendingCaptures(): void {
    const kept = this.pendingOperations.filter(operation => operation.kind !== 'capture')
    this.pendingOperations.length = 0
    this.pendingOperations.push(...kept)
  }

  private load(): Promise<boolean> {
    if (this.loadPromise)
      return this.loadPromise

    this.loadState = 'loading'
    const options: AnalyticsAdapterOptions = { enabled: this.captureEnabled, userId: this.userId }
    this.loadPromise = Promise.resolve()
      .then(() => this.loader(options))
      .then((adapter) => {
        this.adapter = adapter
        this.loadState = 'ready'
        // Always sync the current state (including `null`) so persisted super properties
        // from an earlier run are cleared before queued events flush.
        this.adapter.registerFeatureFlags(this.featureFlags)
        this.flush()
        return true
      })
      .catch(() => {
        this.pendingOperations.length = 0
        this.loadState = 'unavailable'
        return false
      })

    return this.loadPromise
  }

  private enqueue(operation: PendingOperation): void {
    if (this.pendingOperations.length === 100)
      this.pendingOperations.shift()
    this.pendingOperations.push(operation)
  }

  private flush(): void {
    if (!this.adapter)
      return

    for (const operation of this.pendingOperations) {
      switch (operation.kind) {
        case 'capture':
          this.adapter.capture(operation.name, operation.properties, operation.options)
          break
        case 'identify':
          this.adapter.identify(operation.userId)
          break
        case 'register-build-info':
          this.adapter.registerBuildInfo(operation.buildInfo)
          break
        case 'reset-identity':
          this.adapter.resetIdentity()
          break
        case 'set-capture-enabled':
          this.adapter.setCaptureEnabled(operation.enabled)
      }
    }
    this.pendingOperations.length = 0
  }
}

let adapterLoader: AnalyticsAdapterLoader | undefined
const analyticsClient = new AnalyticsClient(async (options) => {
  if (!adapterLoader)
    throw new Error('No analytics adapter has been configured')
  return adapterLoader(options)
})

/** Configures the provider adapter before analytics starts. */
export function configureAnalyticsAdapter(loader: AnalyticsAdapterLoader): void {
  adapterLoader = loader
}

/**
 * A local dev build sends no product events. Every other build sends them, whatever its deployment.
 * The `app_deployment` property only tells the deployments apart in reports.
 */
export function isAnalyticsAvailableInBuild(): boolean {
  return !import.meta.env.DEV
}

export function enableAnalyticsCapture(): boolean {
  if (!isAnalyticsAvailableInBuild() || !adapterLoader)
    return false
  return analyticsClient.syncCapture(true)
}

export function disableAnalyticsCapture(): void {
  if (!isAnalyticsAvailableInBuild() || !adapterLoader)
    return
  analyticsClient.syncCapture(false)
}

export function getAnalyticsIdentityHeaders(): AnalyticsIdentityHeaders | null {
  return analyticsClient.getIdentityHeaders()
}

/** Holds analytics until {@link resolveAnalyticsIdentity} runs. Call it before capture starts. */
export function holdAnalyticsForIdentity(): void {
  analyticsClient.holdForIdentity()
}

/** Names the account of the events held since {@link holdAnalyticsForIdentity}. Null means anonymous. */
export function resolveAnalyticsIdentity(userId: string | null): void {
  analyticsClient.resolveIdentity(userId)
}

export function identifyAnalyticsUser(userId: string): void {
  analyticsClient.identify(userId)
}

export function registerAnalyticsBuildInfo(buildInfo: AboutBuildInfo): void {
  analyticsClient.registerBuildInfo(buildInfo)
}

export function registerAnalyticsFeatureFlags(flags: readonly string[] | null): void {
  analyticsClient.registerFeatureFlags(flags)
}

export function resetAnalyticsIdentity(): void {
  analyticsClient.resetIdentity()
}

export function captureAnalyticsEvent(name: string, properties: object, options?: AnalyticsCaptureOptions): boolean {
  return analyticsClient.capture(name, properties, options)
}

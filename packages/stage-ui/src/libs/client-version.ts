export type ClientVersionProvider = () => Promise<string | null | undefined> | string | null | undefined

const MAX_CLIENT_VERSION_LENGTH = 64
const SEMVER_2_0_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*))*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i

let clientVersionProvider: ClientVersionProvider | null = null
let cachedClientVersionPromise: Promise<string> | undefined

/**
 * Normalizes an app version into a canonical SemVer 2.0.0 string for Cloud targeting.
 * Returns `''` for empty values, the `0.0.0` dev placeholder, or non-SemVer strings.
 */
export function normalizeClientVersion(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/^v/i, '')
  if (!trimmed || trimmed.length > MAX_CLIENT_VERSION_LENGTH || trimmed === '0.0.0')
    return ''
  return SEMVER_2_0_RE.test(trimmed) ? trimmed : ''
}

/** Passing null unregisters the current provider and clears its cached result. */
export function registerClientVersionProvider(provider: ClientVersionProvider | null): void {
  clientVersionProvider = provider
  cachedClientVersionPromise = undefined
}

/** Caches the resolved version for the lifetime of the registered provider because app version is immutable per process. */
export function resolveClientVersion(fallbackVersion?: string | null): Promise<string> {
  const fallback = normalizeClientVersion(fallbackVersion)
  if (!clientVersionProvider)
    return Promise.resolve(fallback)

  if (!cachedClientVersionPromise) {
    const provider = clientVersionProvider
    cachedClientVersionPromise = Promise.resolve()
      .then(() => provider())
      .then(version => normalizeClientVersion(version) || fallback)
      .catch(() => fallback)
  }
  return cachedClientVersionPromise
}

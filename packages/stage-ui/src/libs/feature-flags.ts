import type { InferOutput } from 'valibot'

import { array, boolean, object, picklist, record, string } from 'valibot'

export type FeatureFlagClient = 'web' | 'desktop' | 'mobile'
export type FeatureFlagClientVersionProvider = () => Promise<string | null | undefined> | string | null | undefined

const MAX_CLIENT_VERSION_LENGTH = 64
const SEMVER_2_0_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*))*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i

let clientVersionProvider: FeatureFlagClientVersionProvider | null = null
let cachedClientVersionPromise: Promise<string> | undefined

/**
 * Normalizes an app version for Cloud feature-flag targeting.
 * Returns empty string for empty, invalid, or `0.0.0` dev placeholder versions so clients
 * never claim a bogus SemVer when fetching version-gated flags.
 */
export function normalizeFeatureFlagClientVersion(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/^v/i, '')
  if (!trimmed || trimmed.length > MAX_CLIENT_VERSION_LENGTH || trimmed === '0.0.0')
    return ''
  return SEMVER_2_0_RE.test(trimmed) ? trimmed : ''
}

/**
 * Builds the Cloud feature-flag query path with client platform and optional clientVersion.
 * Web clients omit clientVersion because Cloud treats `client=web` as always running the latest release.
 */
export function buildFeatureFlagsPath(client: FeatureFlagClient, clientVersion?: string | null): string {
  const params = new URLSearchParams({ client })
  if (client !== 'web') {
    const normalized = normalizeFeatureFlagClientVersion(clientVersion)
    if (normalized)
      params.set('clientVersion', normalized)
  }
  return `/v1/feature-flags?${params.toString()}`
}

/**
 * Registers the host-specific app version provider (for example Electron IPC or Capacitor App.getInfo)
 * so feature-flag requests carry the real packaged app version.
 */
export function registerFeatureFlagClientVersionProvider(provider: FeatureFlagClientVersionProvider | null): void {
  clientVersionProvider = provider
  cachedClientVersionPromise = undefined
}

/**
 * Resolves and caches the normalized client version from the registered provider, falling back to
 * `fallbackVersion` when no provider is registered or the provider fails / returns an unusable version.
 */
export function resolveFeatureFlagClientVersion(fallbackVersion?: string | null): Promise<string> {
  const fallback = normalizeFeatureFlagClientVersion(fallbackVersion)
  if (!clientVersionProvider)
    return Promise.resolve(fallback)

  if (!cachedClientVersionPromise) {
    const provider = clientVersionProvider
    cachedClientVersionPromise = Promise.resolve()
      .then(() => provider())
      .then(version => normalizeFeatureFlagClientVersion(version) || fallback)
      .catch(() => fallback)
  }
  return cachedClientVersionPromise
}

export const featureFlagPolicySchema = object({
  key: string(),
  mode: picklist(['cloud-opt-in', 'cloud-controlled']),
  source: picklist(['global', 'account']),
})

export const featureFlagResponseSchema = object({ flags: array(featureFlagPolicySchema) })
export const featureFlagPreferencesSchema = record(string(), boolean())
export const featureFlagVariantPreferencesSchema = record(string(), string())

/** A client-owned experiment. Server policy cannot introduce executable client features. */
export interface FeatureFlag {
  key: string
  titleKey: string
  descriptionKey: string
  defaultEnabled: boolean
  availability: 'local' | 'cloud'
  /** Only the desktop app has the feature, so other apps neither list nor enable it. */
  desktopOnly?: boolean
  /**
   * The ways to run the feature. They exclude each other, so the user picks one while the feature is on. The first
   * option is the default.
   */
  variants?: {
    titleKey: string
    descriptionKey: string
    options: readonly { value: string, titleKey: string }[]
  }
}

export interface FeatureFlagDecision {
  enabled: boolean
  source: 'default' | 'local' | 'global' | 'account'
  selectable: boolean
}

/**
 * The fullscreen mode of the desktop app, where settings and the chat open beside the character. It is a device
 * choice, off by default, and the standalone settings window stays the default.
 *
 * - `single-window`: the main window grows over the screen and shows the mode.
 * - `multi-window`: a window of its own shows the mode, and the main window stays on the desktop as it is.
 */
export const FULLSCREEN_WORKSPACE_FLAG = {
  key: 'fullscreen-workspace',
  titleKey: 'settings.pages.system.experimental.features.fullscreen_workspace.title',
  descriptionKey: 'settings.pages.system.experimental.features.fullscreen_workspace.description',
  defaultEnabled: false,
  availability: 'local',
  desktopOnly: true,
  variants: {
    titleKey: 'settings.pages.system.experimental.features.fullscreen_workspace.window_mode.title',
    descriptionKey: 'settings.pages.system.experimental.features.fullscreen_workspace.window_mode.description',
    options: [
      { value: 'single-window', titleKey: 'settings.pages.system.experimental.features.fullscreen_workspace.window_mode.single_window' },
      { value: 'multi-window', titleKey: 'settings.pages.system.experimental.features.fullscreen_workspace.window_mode.multi_window' },
    ],
  },
} as const satisfies FeatureFlag

/** Device opt-in selects one scheduler. Disabling the experiment leaves the request byte gate active. */
export const CONVERSATION_COMPACT_FLAG: FeatureFlag = {
  key: 'conversation-compact',
  titleKey: 'settings.pages.system.experimental.features.conversation_compact.title',
  descriptionKey: 'settings.pages.system.experimental.features.conversation_compact.description',
  defaultEnabled: false,
  availability: 'local',
  variants: {
    titleKey: 'settings.pages.system.experimental.features.conversation_compact.mode.title',
    descriptionKey: 'settings.pages.system.experimental.features.conversation_compact.mode.description',
    options: [
      { value: 'synchronous', titleKey: 'settings.pages.system.experimental.features.conversation_compact.mode.synchronous' },
      { value: 'background', titleKey: 'settings.pages.system.experimental.features.conversation_compact.mode.background' },
    ],
  },
}

/** Public Cloud announcements on the stage surface. This feature starts disabled until Cloud grants rollout access. */
export const CLOUD_ANNOUNCEMENTS_FLAG: FeatureFlag = {
  key: 'cloud-announcements',
  titleKey: 'settings.pages.system.experimental.features.cloud_announcements.title',
  descriptionKey: 'settings.pages.system.experimental.features.cloud_announcements.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/**
 * The import of chats, memory, and a character from another AI app, in Settings > Data. The readers of the export
 * files have no real export as evidence yet, so the feature starts disabled until Cloud grants rollout access.
 */
export const CHAT_MIGRATION_FLAG: FeatureFlag = {
  key: 'chat-migration',
  titleKey: 'settings.pages.system.experimental.features.chat_migration.title',
  descriptionKey: 'settings.pages.system.experimental.features.chat_migration.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/**
 * The character template of the market for a new device that is online, in its language. Without the flag, a new
 * device keeps the template built into the app, and the card store makes no Cloud request for it.
 */
export const MARKET_CHARACTER_TEMPLATE_FLAG: FeatureFlag = {
  key: 'market-character-template',
  titleKey: 'settings.pages.system.experimental.features.market_character_template.title',
  descriptionKey: 'settings.pages.system.experimental.features.market_character_template.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/**
 * The sync of long-term memory to the account, under the `characters` sync switch. Memory holds what a character
 * learned about its owner, so the sync starts disabled until Cloud grants rollout access.
 */
export const MEMORY_SYNC_FLAG: FeatureFlag = {
  key: 'memory-sync',
  titleKey: 'settings.pages.system.experimental.features.memory_sync.title',
  descriptionKey: 'settings.pages.system.experimental.features.memory_sync.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/** Only implemented experiments belong here. An empty catalog produces an empty settings page. */
export const featureFlags: readonly FeatureFlag[] = [FULLSCREEN_WORKSPACE_FLAG, CONVERSATION_COMPACT_FLAG, CLOUD_ANNOUNCEMENTS_FLAG, CHAT_MIGRATION_FLAG, MARKET_CHARACTER_TEMPLATE_FLAG, MEMORY_SYNC_FLAG]

/** The variant of a feature: the saved one while the feature still offers it, otherwise the first one. */
export function resolveFeatureVariant(feature: FeatureFlag | undefined, saved: string | undefined): string | undefined {
  const options = feature?.variants?.options
  if (!options?.length)
    return undefined
  return options.some(option => option.value === saved) ? saved : options[0].value
}

/** The experiments that an app offers. An app other than the desktop app leaves out the desktop-only ones. */
export function offeredFeatureFlags(desktop: boolean): readonly FeatureFlag[] {
  return featureFlags.filter(feature => desktop || !feature.desktopOnly)
}

/** Missing cloud grants disable features. Only local and account-granted opt-in features expose settings. */
export function resolveFeatureFlag(feature: FeatureFlag, preference: boolean | undefined, policy: InferOutput<typeof featureFlagPolicySchema> | undefined, authenticated: boolean): FeatureFlagDecision {
  if (feature.availability === 'local')
    return { enabled: preference ?? feature.defaultEnabled, source: preference === undefined ? 'default' : 'local', selectable: true }

  if (!policy || policy.key !== feature.key)
    return { enabled: false, source: 'default', selectable: false }

  if (policy.mode === 'cloud-controlled')
    return { enabled: true, source: policy.source, selectable: false }

  if (!authenticated)
    return { enabled: false, source: 'default', selectable: false }

  return { enabled: preference ?? false, source: preference === undefined ? policy.source : 'local', selectable: true }
}

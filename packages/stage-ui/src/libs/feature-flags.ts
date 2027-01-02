import type { InferOutput } from 'valibot'

import type { ClientVersionProvider } from './client-version'

import { array, boolean, object, picklist, record, string } from 'valibot'

import { normalizeClientVersion, registerClientVersionProvider, resolveClientVersion } from './client-version'

export type FeatureFlagClient = 'web' | 'desktop' | 'mobile'
export type FeatureFlagClientVersionProvider = ClientVersionProvider

export const normalizeFeatureFlagClientVersion = normalizeClientVersion
export const registerFeatureFlagClientVersionProvider = registerClientVersionProvider
export const resolveFeatureFlagClientVersion = resolveClientVersion

/**
 * Builds the Cloud feature-flag query path with client platform and optional clientVersion.
 * Web clients omit clientVersion because Cloud treats `client=web` as always running the latest release.
 */
export function buildFeatureFlagsPath(client: FeatureFlagClient, clientVersion?: string | null): string {
  const params = new URLSearchParams({ client })
  if (client !== 'web') {
    const normalized = normalizeClientVersion(clientVersion)
    if (normalized)
      params.set('clientVersion', normalized)
  }
  return `/v1/feature-flags?${params.toString()}`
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
 * The notice of a new version on a character, a model, or a background from the market, and its update action. The
 * source of an item shows without the flag. Without it, no page makes a Cloud request for the market.
 */
export const MARKET_CARD_UPDATES_FLAG: FeatureFlag = {
  key: 'market-card-updates',
  titleKey: 'settings.pages.system.experimental.features.market_card_updates.title',
  descriptionKey: 'settings.pages.system.experimental.features.market_card_updates.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/**
 * The account sync: one engine reads the change feed of the account and sends local changes in batch requests.
 * While it is off, each kind of data keeps the sync from before it. It starts disabled until Cloud grants rollout
 * access, because it needs the change feed of the API. See `docs/ai/adr/2026-12-06-account-sync.md`.
 */
export const ACCOUNT_SYNC_FLAG: FeatureFlag = {
  key: 'account-sync',
  titleKey: 'settings.pages.system.experimental.features.account_sync.title',
  descriptionKey: 'settings.pages.system.experimental.features.account_sync.description',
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

/**
 * The signatures of recipes: the author signs a recipe with the account, and a client shows who signed a recipe file and
 * whether someone changed it. It starts disabled until Cloud grants rollout access, because it needs the signing routes
 * of Cloud. See `docs/ai/adr/2026-12-31-recipe-signatures.md`.
 */
export const RECIPE_SIGNATURES_FLAG: FeatureFlag = {
  key: 'recipe-signatures',
  titleKey: 'settings.pages.system.experimental.features.recipe_signatures.title',
  descriptionKey: 'settings.pages.system.experimental.features.recipe_signatures.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/**
 * The handle of the account, for example `@name`, in Settings > Account. The market shows it on the pages of an author.
 * It starts disabled until Cloud grants rollout access, because it needs the username routes of the Auth service.
 * See `server/docs/ai/adr/2027-01-02-account-username.md`.
 */
export const ACCOUNT_USERNAME_FLAG: FeatureFlag = {
  key: 'account-username',
  titleKey: 'settings.pages.system.experimental.features.account_username.title',
  descriptionKey: 'settings.pages.system.experimental.features.account_username.description',
  defaultEnabled: false,
  availability: 'cloud',
}

/** Only implemented experiments belong here. An empty catalog produces an empty settings page. */
export const featureFlags: readonly FeatureFlag[] = [FULLSCREEN_WORKSPACE_FLAG, CLOUD_ANNOUNCEMENTS_FLAG, CHAT_MIGRATION_FLAG, MARKET_CHARACTER_TEMPLATE_FLAG, MARKET_CARD_UPDATES_FLAG, MEMORY_SYNC_FLAG, ACCOUNT_SYNC_FLAG, RECIPE_SIGNATURES_FLAG, ACCOUNT_USERNAME_FLAG]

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

const knownClientFlagKeys = new Set(featureFlags.map(feature => feature.key))

/**
 * Collects the sorted, deduplicated keys of currently effective feature flags for analytics super properties.
 * Includes every offered client flag whose resolved decision is enabled, plus cloud-controlled policies
 * outside the client catalog (for example server-scoped Cloud flags such as `daily-checkin`).
 * Desktop-only client flags remain excluded on non-desktop platforms.
 */
export function collectActiveFeatureFlagKeys(
  offered: readonly FeatureFlag[],
  policies: readonly InferOutput<typeof featureFlagPolicySchema>[],
  isOfferedEnabled: (feature: FeatureFlag) => boolean,
): string[] {
  const active = new Set<string>()
  for (const feature of offered) {
    if (isOfferedEnabled(feature))
      active.add(feature.key)
  }
  for (const policy of policies) {
    if (policy.mode === 'cloud-controlled' && !knownClientFlagKeys.has(policy.key))
      active.add(policy.key)
  }
  return [...active].sort()
}

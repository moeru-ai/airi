import { isAfter, isValid, parseISO } from 'date-fns'

/** Origin of a Composio connection or tool execution. */
export type ComposioSource = 'cloud' | 'local'

export interface ComposioToolkitRecord {
  slug: string
  name: string
  logo: string | null
  isNoAuth: boolean
  isConnected: boolean
  connectedAccountId: string | null
  connectionStatus: string | null
}

export interface ComposioSourceConnection {
  isConnected: boolean
  connectedAccountId: string | null
  connectionStatus: string | null
}

export interface MergedComposioToolkit {
  slug: string
  name: string
  logo: string | null
  isNoAuth: boolean
  cloud: ComposioSourceConnection | null
  local: ComposioSourceConnection | null
  /**
   * The single source selected for tool discovery and execution when this toolkit is active.
   *
   * Precedence:
   * 1. Explicit per-toolkit override when that source is connected.
   * 2. Global preferred source when connected.
   * 3. Remaining connected source.
   */
  activeSource: ComposioSource | null
  /** Connected on both cloud and local sources, so the user can choose precedence. */
  hasBothConnections: boolean
  /** True when the user explicitly disabled this toolkit for the chat agent. */
  disabled: boolean
  /** True when the chat agent can search and invoke tools for this toolkit. */
  enabledForAgent: boolean
}

export interface ComposioMigrationCandidate {
  slug: string
  name: string
  logo: string | null
  localConnectedAccountId: string | null
}

export interface MergeComposioToolkitsOptions {
  preferredSource: ComposioSource
  toolkitSourceOverrides: Record<string, ComposioSource>
  disabledToolkits: readonly string[]
  cloudAvailable: boolean
}

export interface MergeComposioToolkitsResult {
  toolkits: MergedComposioToolkit[]
  migrationCandidates: ComposioMigrationCandidate[]
}

export interface ComposioSyncedSettings {
  enabled: boolean
  preferredSource: ComposioSource
  toolkitSourceOverrides: Record<string, ComposioSource>
  disabledToolkits: string[]
  localApiKey?: string
  localBaseUrl?: string
  localUserId?: string
}

export interface ComposioSettingsSyncSnapshot {
  settings: ComposioSyncedSettings
  updatedAt: string | null
}

/**
 * Normalizes a Composio toolkit slug to lowercase without surrounding whitespace.
 *
 * @example
 * normalizeToolkitSlug('  GitHub ')
 * // => 'github'
 */
export function normalizeToolkitSlug(slug: string): string {
  return slug.trim().toLowerCase()
}

/**
 * Infers the toolkit slug prefix from a Composio tool slug when a caller omits an explicit hint.
 *
 * @example
 * inferToolkitFromToolSlug('GMAIL_FETCH_EMAILS')
 * // => 'gmail'
 */
export function inferToolkitFromToolSlug(toolSlug: string): string | null {
  const normalized = toolSlug.trim()
  const separatorIndex = normalized.indexOf('_')
  if (separatorIndex <= 0)
    return null

  return normalizeToolkitSlug(normalized.slice(0, separatorIndex))
}

function resolveActiveSource(
  slug: string,
  cloudConnected: boolean,
  localConnected: boolean,
  options: MergeComposioToolkitsOptions,
): ComposioSource | null {
  if (!cloudConnected && !localConnected)
    return null

  const override = options.toolkitSourceOverrides[slug]
  if (override === 'cloud' && cloudConnected)
    return 'cloud'
  if (override === 'local' && localConnected)
    return 'local'

  if (options.preferredSource === 'cloud' && cloudConnected)
    return 'cloud'
  if (options.preferredSource === 'local' && localConnected)
    return 'local'

  return cloudConnected ? 'cloud' : 'local'
}

/**
 * Merges cloud-hosted and local-BYOK Composio toolkits into one deduplicated catalog.
 *
 * Keeps both connection states visible while selecting one active source per toolkit
 * so chat tool discovery and execution never double-register or double-execute.
 */
export function mergeComposioToolkits(
  cloudToolkits: readonly ComposioToolkitRecord[],
  localToolkits: readonly ComposioToolkitRecord[],
  options: MergeComposioToolkitsOptions,
): MergeComposioToolkitsResult {
  const disabledSet = new Set(options.disabledToolkits.map(normalizeToolkitSlug))
  const normalizedOverrides: Record<string, ComposioSource> = {}
  for (const [slug, source] of Object.entries(options.toolkitSourceOverrides)) {
    normalizedOverrides[normalizeToolkitSlug(slug)] = source
  }

  const effectiveOptions: MergeComposioToolkitsOptions = {
    ...options,
    toolkitSourceOverrides: normalizedOverrides,
  }

  const bySlug = new Map<string, {
    slug: string
    name: string
    logo: string | null
    isNoAuth: boolean
    cloud: ComposioSourceConnection | null
    local: ComposioSourceConnection | null
  }>()

  for (const item of cloudToolkits) {
    const slug = normalizeToolkitSlug(item.slug)
    bySlug.set(slug, {
      slug,
      name: item.name,
      logo: item.logo,
      isNoAuth: item.isNoAuth,
      cloud: {
        isConnected: item.isConnected,
        connectedAccountId: item.connectedAccountId,
        connectionStatus: item.connectionStatus,
      },
      local: null,
    })
  }

  for (const item of localToolkits) {
    const slug = normalizeToolkitSlug(item.slug)
    const existing = bySlug.get(slug)
    const localConn: ComposioSourceConnection = {
      isConnected: item.isConnected,
      connectedAccountId: item.connectedAccountId,
      connectionStatus: item.connectionStatus,
    }

    if (existing) {
      existing.local = localConn
      if (!existing.logo && item.logo)
        existing.logo = item.logo
      if (!existing.isNoAuth && item.isNoAuth)
        existing.isNoAuth = true
    }
    else {
      bySlug.set(slug, {
        slug,
        name: item.name,
        logo: item.logo,
        isNoAuth: item.isNoAuth,
        cloud: null,
        local: localConn,
      })
    }
  }

  const toolkits: MergedComposioToolkit[] = []
  const migrationCandidates: ComposioMigrationCandidate[] = []

  for (const entry of bySlug.values()) {
    const cloudConnected = Boolean(entry.cloud?.isConnected)
    const localConnected = Boolean(entry.local?.isConnected)
    const activeSource = resolveActiveSource(entry.slug, cloudConnected, localConnected, effectiveOptions)
    const disabled = disabledSet.has(entry.slug)

    toolkits.push({
      slug: entry.slug,
      name: entry.name,
      logo: entry.logo,
      isNoAuth: entry.isNoAuth,
      cloud: entry.cloud,
      local: entry.local,
      activeSource,
      hasBothConnections: cloudConnected && localConnected,
      disabled,
      enabledForAgent: activeSource !== null && !disabled,
    })

    // Only real OAuth/API connections on local that are absent on cloud need migration.
    if (options.cloudAvailable && !entry.isNoAuth && localConnected && !cloudConnected) {
      migrationCandidates.push({
        slug: entry.slug,
        name: entry.name,
        logo: entry.logo,
        localConnectedAccountId: entry.local?.connectedAccountId ?? null,
      })
    }
  }

  toolkits.sort((a, b) => {
    const aConnected = a.activeSource !== null ? 0 : 1
    const bConnected = b.activeSource !== null ? 0 : 1
    if (aConnected !== bConnected)
      return aConnected - bConnected
    return a.name.localeCompare(b.name)
  })

  migrationCandidates.sort((a, b) => a.name.localeCompare(b.name))

  return { toolkits, migrationCandidates }
}

function parseIsoDateOrNull(value: string | null | undefined): Date | null {
  if (!value)
    return null
  const parsed = parseISO(value)
  return isValid(parsed) ? parsed : null
}

/**
 * Merges device-local Composio preferences with cloud-synced settings on sign-in.
 *
 * A working local BYOK API key on this device is never overwritten by an empty or
 * older cloud snapshot. Newer cloud timestamps win for scalar preferences when
 * both sides have been saved.
 */
export function mergeComposioSettingsSync(
  local: ComposioSettingsSyncSnapshot,
  remote: ComposioSettingsSyncSnapshot | null,
): ComposioSyncedSettings {
  if (!remote)
    return local.settings

  const localTime = parseIsoDateOrNull(local.updatedAt)
  const remoteTime = parseIsoDateOrNull(remote.updatedAt)
  const remoteIsNewer = remoteTime !== null && (localTime === null || isAfter(remoteTime, localTime))

  const localKey = local.settings.localApiKey?.trim() ?? ''
  const remoteKey = remote.settings.localApiKey?.trim() ?? ''

  // Keep a working local BYOK key on this device; adopt cloud key when local has none.
  const localApiKey = localKey || remoteKey || undefined
  const localBaseUrl = local.settings.localBaseUrl?.trim() || remote.settings.localBaseUrl?.trim() || undefined
  const localUserId = local.settings.localUserId?.trim() || remote.settings.localUserId?.trim() || undefined

  const toolkitSourceOverrides: Record<string, ComposioSource> = remoteIsNewer
    ? { ...local.settings.toolkitSourceOverrides, ...remote.settings.toolkitSourceOverrides }
    : { ...remote.settings.toolkitSourceOverrides, ...local.settings.toolkitSourceOverrides }

  const disabledToolkits = [...new Set([
    ...remote.settings.disabledToolkits.map(normalizeToolkitSlug),
    ...local.settings.disabledToolkits.map(normalizeToolkitSlug),
  ])].sort()

  return {
    enabled: local.settings.enabled || remote.settings.enabled,
    preferredSource: remoteIsNewer ? remote.settings.preferredSource : local.settings.preferredSource,
    toolkitSourceOverrides,
    disabledToolkits,
    localApiKey,
    localBaseUrl,
    localUserId,
  }
}

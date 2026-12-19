import type { StorageLike } from '@vueuse/core'
import type { InferOutput } from 'valibot'
import type { MaybeRefOrGetter } from 'vue'

import {
  announcementReadServiceGetAnnouncementReads,
  announcementReadServiceMarkAnnouncementsRead,
  announcementServiceListAnnouncements,
} from '@proj-airi/cloud-client'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { useStorage, useWindowFocus } from '@vueuse/core'
import { isAfter, parseISO } from 'date-fns'
import { array, boolean, isoTimestamp, nonEmpty, object, optional, parse, picklist, pipe, safeParse, string, unknown } from 'valibot'
import { computed, onScopeDispose, shallowRef, toValue, watch } from 'vue'

import { authedFetch } from '../libs/auth-fetch'
import { normalizeClientVersion } from '../libs/client-version'
import { getCloudUrl } from '../libs/server'

/** Cloud accepts one concrete client surface per announcement query. */
export type AnnouncementClient = 'web' | 'desktop' | 'mobile'

export const normalizeAnnouncementClientVersion = normalizeClientVersion

export interface UseAnnouncementsOptions {
  /**
   * Optional client SemVer string sent to Cloud for version-targeted announcements.
   * - `undefined` or `''`: omit `clientVersion` (e.g. Web, which Cloud always treats as latest).
   * - `null`: version is still resolving asynchronously (for example Electron IPC); wait before
   *   sending the first request so the client never flashes an unversioned response.
   */
  clientVersion?: MaybeRefOrGetter<string | null | undefined>
}

/** Polling cadence for public announcements while a stage stays open. */
const REFRESH_INTERVAL_MS = 60_000
/** Expiry check cadence so finished announcements disappear without waiting for a poll. */
const EXPIRY_TICK_MS = 1_000
/** Upper bound for a single Cloud announcement request. */
const REQUEST_TIMEOUT_MS = 10_000

/** Maximum number of announcement IDs retained in local read history. */
const MAX_STORED_IDS = 100
/** Profile setting key tracking announcements the user has viewed. */
export const SEEN_ANNOUNCEMENTS_STORAGE_KEY = defineProfileSetting('announcements', 'seen-ids', { syncGroup: 'preferences' })
/** Profile setting key tracking auto-open announcements already dismissed by the user. */
export const DISMISSED_AUTO_OPEN_STORAGE_KEY = defineProfileSetting('announcements', 'dismissed-auto-open-ids', { syncGroup: 'preferences' })

const storedIdsSchema = array(pipe(string(), nonEmpty()))
const readsResponseSchema = object({
  announcementIds: optional(array(pipe(string(), nonEmpty())), []),
})

const envelopeSchema = object({
  announcements: optional(array(unknown()), []),
})

const contentSchema = object({
  id: pipe(string(), nonEmpty()),
  locale: pipe(string(), nonEmpty()),
  layout: picklist(['portrait', 'landscape']),
  autoOpen: optional(boolean(), false),
  title: pipe(string(), nonEmpty()),
  body: pipe(string(), nonEmpty()),
  coverUrl: optional(string(), ''),
  actionLabel: optional(string(), ''),
  actionUrl: optional(string(), ''),
  startsAt: pipe(string(), isoTimestamp()),
  endsAt: optional(string(), ''),
})

/** Public announcement content validated at the Cloud response boundary. */
export type AnnouncementContent = InferOutput<typeof contentSchema>

function resolveCoverUrl(rawCoverUrl: string, id: string, baseUrl: string): string | null {
  if (rawCoverUrl === '')
    return ''

  let base: URL
  try {
    base = new URL(baseUrl)
  }
  catch {
    return null
  }

  const basePath = base.pathname.replace(/\/+$/, '')
  const expectedRoute = `/v1/announcements/${encodeURIComponent(id)}/cover`

  // Cloud sends a Cloud-relative path. Preserving `basePath` keeps the URL valid
  // through same-origin reverse proxies such as the Web BFF `/cloud` prefix.
  if (rawCoverUrl === expectedRoute)
    return `${base.origin}${basePath}${expectedRoute}`

  let parsed: URL
  try {
    parsed = new URL(rawCoverUrl)
  }
  catch {
    return null
  }

  if (
    parsed.origin !== base.origin
    || parsed.pathname !== `${basePath}${expectedRoute}`
    || parsed.search !== ''
    || parsed.hash !== ''
    || parsed.username !== ''
    || parsed.password !== ''
  ) {
    return null
  }

  return parsed.href
}

function isValidAction(actionUrl: string, actionLabel: string): boolean {
  if (actionUrl === '')
    return true
  if (actionLabel.trim() === '')
    return false

  try {
    const parsed = new URL(actionUrl)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
  }
  catch {
    return false
  }
}

function isValidExpiry(endsAt: string): boolean {
  if (endsAt === '')
    return true
  return safeParse(pipe(string(), isoTimestamp()), endsAt).success
}

/**
 * Validates and normalizes the Cloud announcements response.
 * Individual invalid entries are skipped so one malformed announcement does not hide valid ones.
 */
export function parseAnnouncements(data: unknown, baseUrl: string): AnnouncementContent[] {
  const envelope = parse(envelopeSchema, data)
  const items: AnnouncementContent[] = []

  for (const raw of envelope.announcements) {
    const parsed = safeParse(contentSchema, raw)
    if (!parsed.success)
      continue

    const item = parsed.output
    const coverUrl = resolveCoverUrl(item.coverUrl, item.id, baseUrl)
    if (coverUrl === null)
      continue
    if (!isValidExpiry(item.endsAt))
      continue
    if (!isValidAction(item.actionUrl, item.actionLabel))
      continue

    items.push({
      ...item,
      coverUrl,
    })
  }

  return items
}

/**
 * Reports whether an announcement is active at `now`.
 * `startsAt` is inclusive and `endsAt` is exclusive, matching Cloud publication rules.
 */
export function isAnnouncementActive(item: AnnouncementContent, now: Date): boolean {
  const startsAt = parseISO(item.startsAt)
  if (isAfter(startsAt, now))
    return false
  if (item.endsAt === '')
    return true
  const endsAt = parseISO(item.endsAt)
  return isAfter(endsAt, now)
}

/**
 * Reads public Cloud announcements for one mounted stage.
 *
 * State model:
 * - Changing `client` or `locale` clears old content, aborts any in-flight request, and fetches again.
 * - Refresh failures clear stale content while keeping `error` available for diagnostics.
 * - Polling and local expiry checks stop when the owning Vue scope disposes.
 */
export function useAnnouncements(
  client: MaybeRefOrGetter<AnnouncementClient>,
  locale: MaybeRefOrGetter<string>,
  options: UseAnnouncementsOptions = {},
) {
  const baseUrl = getCloudUrl()
  const entries = shallowRef<AnnouncementContent[]>([])
  const now = shallowRef(new Date())
  const error = shallowRef<unknown>(null)
  /** True until the first response, or failure, for the current client and locale. Background refreshes keep it false. */
  const loading = shallowRef(true)

  let controller: AbortController | undefined
  let disposed = false

  function resolvedClientVersion(): string | null | undefined {
    const raw = toValue(options.clientVersion)
    if (raw === null)
      return null
    if (raw === undefined)
      return undefined
    return normalizeAnnouncementClientVersion(raw)
  }

  async function refresh() {
    const version = resolvedClientVersion()
    if (version === null)
      return

    controller?.abort()
    const request = new AbortController()
    controller = request

    try {
      const query: {
        client: AnnouncementClient
        locale: string
        limit: number
        clientVersion?: string
      } = {
        client: toValue(client),
        locale: toValue(locale),
        limit: 100,
      }
      if (version)
        query.clientVersion = version

      const { data } = await announcementServiceListAnnouncements({
        baseUrl,
        query,
        credentials: 'omit',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        throwOnError: true,
      })
      if (disposed || request.signal.aborted)
        return
      entries.value = parseAnnouncements(data, baseUrl)
      error.value = null
      loading.value = false
    }
    catch (caught) {
      if (disposed || request.signal.aborted)
        return
      // Announcements are optional. Hide stale entries when publication status cannot be verified.
      entries.value = []
      error.value = caught
      loading.value = false
    }
  }

  watch([() => toValue(client), () => toValue(locale), resolvedClientVersion], ([, , version]) => {
    controller?.abort()
    entries.value = []
    loading.value = true
    if (version === null)
      return
    void refresh()
  }, { immediate: true })

  const expiryTimer = setInterval(() => {
    now.value = new Date()
  }, EXPIRY_TICK_MS)
  const refreshTimer = setInterval(() => {
    void refresh()
  }, REFRESH_INTERVAL_MS)

  onScopeDispose(() => {
    disposed = true
    clearInterval(expiryTimer)
    clearInterval(refreshTimer)
    controller?.abort()
  })

  const announcements = computed(() => entries.value.filter(item => isAnnouncementActive(item, now.value)))

  return {
    announcements,
    error,
    loading,
    refresh,
  }
}

function deserializeStoredIds(raw: unknown): string[] {
  if (typeof raw === 'string')
    return readStoredIds(raw)
  const parsed = safeParse(storedIdsSchema, raw)
  return parsed.success ? parsed.output.slice(-MAX_STORED_IDS) : []
}

function readStoredIds(raw: string): string[] {
  try {
    const parsed = safeParse(storedIdsSchema, JSON.parse(raw))
    return parsed.success ? parsed.output.slice(-MAX_STORED_IDS) : []
  }
  catch {
    return []
  }
}

function appendUniqueIds(current: readonly string[], incoming: readonly string[]): string[] {
  const next = [...current]
  let changed = false
  for (const id of incoming) {
    if (!id || next.includes(id))
      continue
    next.push(id)
    changed = true
  }
  if (!changed)
    return current as string[]
  return next.slice(-MAX_STORED_IDS)
}

export interface AnnouncementReadStateOptions {
  /** Whether the user is signed in with Cloud credentials. Defaults to false (guest local storage). */
  signedIn?: MaybeRefOrGetter<boolean>
  /** Current account ID used to isolate dismissal state per account. */
  accountId?: MaybeRefOrGetter<string>
  /** Override local storage backend (defaults to browser `localStorage`). */
  storage?: StorageLike
}

/**
 * Tracks read announcements and auto-open dismissal state across signed-in devices and guests.
 *
 * State model:
 * - Signed-in accounts synchronize read IDs through Cloud (`GET`/`POST /v1/announcements/reads`),
 *   waiting for the initial read fetch before auto-opening so read announcements never flash open on a new device.
 * - Signed-out guests fall back to local storage (`SEEN_ANNOUNCEMENTS_STORAGE_KEY`).
 * - Closing the panel records `dismissedAutoOpenIds` locally (scoped by account) so closing stops
 *   re-opening while keeping the unread dot accurate for unviewed slides.
 */
export function useAnnouncementReadState(
  announcements: MaybeRefOrGetter<readonly AnnouncementContent[]>,
  options: AnnouncementReadStateOptions = {},
) {
  const baseUrl = getCloudUrl()
  const isSignedIn = computed(() => Boolean(toValue(options.signedIn)))
  const currentAccountId = computed(() => toValue(options.accountId) ?? '')

  const serializer = {
    read: readStoredIds,
    write: (value: string[]) => JSON.stringify(value.slice(-MAX_STORED_IDS)),
  }
  const settingOptions = {
    flush: 'sync' as const,
    deserialize: deserializeStoredIds,
    serialize: (value: string[]) => value.slice(-MAX_STORED_IDS),
  }
  const guestSeenIds = options.storage
    ? useStorage<string[]>(SEEN_ANNOUNCEMENTS_STORAGE_KEY, [], options.storage, { flush: 'sync', serializer })
    : useProfileSetting<string[]>(SEEN_ANNOUNCEMENTS_STORAGE_KEY, [], settingOptions)
  const dismissedAutoOpenIds = options.storage
    ? useStorage<string[]>(DISMISSED_AUTO_OPEN_STORAGE_KEY, [], options.storage, { flush: 'sync', serializer })
    : useProfileSetting<string[]>(DISMISSED_AUTO_OPEN_STORAGE_KEY, [], settingOptions)

  const serverSeenIds = shallowRef<string[]>([])
  // Track which signed-in account scope has completed its initial read fetch so
  // `readsReady` flips to false synchronously on sign-in or account switch,
  // before watchers flush.
  const serverReadsScope = computed(() => isSignedIn.value ? `signed-in:${currentAccountId.value}` : null)
  const loadedServerReadsScope = shallowRef<string | null>(null)
  let generation = 0
  let pendingMarks = new Set<string>()
  let controller: AbortController | undefined
  let disposed = false

  function dismissalKey(id: string): string {
    const scope = isSignedIn.value && currentAccountId.value ? currentAccountId.value : 'guest'
    return `${scope}:${id}`
  }

  async function flushPendingMarks(requestGeneration: number) {
    if (!isSignedIn.value || pendingMarks.size === 0)
      return
    const batch = [...pendingMarks]
    try {
      await announcementReadServiceMarkAnnouncementsRead({
        baseUrl,
        fetch: authedFetch,
        body: { announcementIds: batch },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        throwOnError: true,
      })
      if (requestGeneration !== generation)
        return
      for (const id of batch)
        pendingMarks.delete(id)
    }
    catch {
      // Keep failed marks in pendingMarks so the next focus refresh retries them.
    }
  }

  async function refreshServerReads() {
    const requestScope = serverReadsScope.value
    if (!requestScope)
      return
    const requestGeneration = generation
    if (pendingMarks.size > 0)
      await flushPendingMarks(requestGeneration)
    if (disposed || requestGeneration !== generation)
      return
    controller?.abort()
    const request = new AbortController()
    controller = request
    try {
      const { data } = await announcementReadServiceGetAnnouncementReads({
        baseUrl,
        fetch: authedFetch,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        throwOnError: true,
      })
      if (disposed || request.signal.aborted || requestGeneration !== generation)
        return
      const parsed = safeParse(readsResponseSchema, data ?? {})
      const remoteIds = parsed.success ? parsed.output.announcementIds : []
      // Announcement reads are monotonic per account, so merge remote IDs with any reads
      // recorded locally while the GET request was in flight.
      serverSeenIds.value = appendUniqueIds(serverSeenIds.value, [...remoteIds, ...pendingMarks])
      loadedServerReadsScope.value = requestScope
    }
    catch {
      if (disposed || request.signal.aborted || requestGeneration !== generation)
        return
      // Fail open so a transient Cloud read failure does not permanently suppress auto-open.
      loadedServerReadsScope.value = requestScope
    }
  }

  watch([isSignedIn, currentAccountId], ([signedIn]) => {
    generation++
    controller?.abort()
    pendingMarks = new Set()
    serverSeenIds.value = []
    loadedServerReadsScope.value = null
    if (signedIn)
      void refreshServerReads()
  }, { immediate: true })

  const windowFocused = useWindowFocus()
  watch(windowFocused, (focused) => {
    if (focused && isSignedIn.value)
      void refreshServerReads()
  })

  onScopeDispose(() => {
    disposed = true
    controller?.abort()
  })

  const readsReady = computed(() => !isSignedIn.value || loadedServerReadsScope.value === serverReadsScope.value)
  const seenIds = computed(() => isSignedIn.value ? serverSeenIds.value : guestSeenIds.value)
  const seenSet = computed(() => new Set(seenIds.value))
  const dismissedAutoOpenSet = computed(() => new Set(dismissedAutoOpenIds.value))

  const unreadAnnouncements = computed(() => {
    if (!readsReady.value)
      return []
    return toValue(announcements).filter(item => !seenSet.value.has(item.id))
  })
  const hasUnread = computed(() => unreadAnnouncements.value.length > 0)
  const nextAutoOpenAnnouncement = computed(() => {
    if (!readsReady.value)
      return undefined
    return toValue(announcements).find(item =>
      item.autoOpen
      && !seenSet.value.has(item.id)
      && !dismissedAutoOpenSet.value.has(dismissalKey(item.id)),
    )
  })

  function markSeen(id: string) {
    if (!id || seenSet.value.has(id))
      return
    if (isSignedIn.value) {
      const requestGeneration = generation
      pendingMarks.add(id)
      serverSeenIds.value = appendUniqueIds(serverSeenIds.value, [id])
      void announcementReadServiceMarkAnnouncementsRead({
        baseUrl,
        fetch: authedFetch,
        body: { announcementIds: [id] },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        throwOnError: true,
      }).then(() => {
        if (requestGeneration === generation)
          pendingMarks.delete(id)
      }).catch(() => {
        // Keep optimistic read state for this session; next focus or reload reconciles with Cloud.
      })
      return
    }
    guestSeenIds.value = appendUniqueIds(guestSeenIds.value, [id])
  }

  function markAutoOpenDismissed(ids: readonly string[]) {
    if (ids.length === 0)
      return
    const keys = ids.map(id => dismissalKey(id))
    const next = appendUniqueIds(dismissedAutoOpenIds.value, keys)
    if (next !== dismissedAutoOpenIds.value)
      dismissedAutoOpenIds.value = next
  }

  return {
    seenIds,
    dismissedAutoOpenIds,
    readsReady,
    unreadAnnouncements,
    hasUnread,
    nextAutoOpenAnnouncement,
    markSeen,
    markAutoOpenDismissed,
    refreshServerReads,
  }
}

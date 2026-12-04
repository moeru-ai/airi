import type { InferOutput } from 'valibot'
import type { MaybeRefOrGetter } from 'vue'

import { announcementServiceListAnnouncements } from '@proj-airi/cloud-client'
import { isAfter, parseISO } from 'date-fns'
import { array, isoTimestamp, nonEmpty, object, optional, parse, picklist, pipe, safeParse, string, unknown } from 'valibot'
import { computed, onScopeDispose, shallowRef, toValue, watch } from 'vue'

import { getCloudUrl } from '../libs/server'

/** Cloud accepts one concrete client surface per announcement query. */
export type AnnouncementClient = 'web' | 'desktop' | 'mobile'

/** Polling cadence for public announcements while a stage stays open. */
const REFRESH_INTERVAL_MS = 60_000
/** Expiry check cadence so finished announcements disappear without waiting for a poll. */
const EXPIRY_TICK_MS = 1_000
/** Upper bound for a single Cloud announcement request. */
const REQUEST_TIMEOUT_MS = 10_000

const envelopeSchema = object({
  announcements: optional(array(unknown()), []),
})

const contentSchema = object({
  id: pipe(string(), nonEmpty()),
  locale: pipe(string(), nonEmpty()),
  layout: picklist(['portrait', 'landscape']),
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
) {
  const baseUrl = getCloudUrl()
  const entries = shallowRef<AnnouncementContent[]>([])
  const now = shallowRef(new Date())
  const error = shallowRef<unknown>(null)

  let controller: AbortController | undefined
  let disposed = false

  async function refresh() {
    controller?.abort()
    const request = new AbortController()
    controller = request

    try {
      const { data } = await announcementServiceListAnnouncements({
        baseUrl,
        query: { client: toValue(client), locale: toValue(locale), limit: 100 },
        credentials: 'omit',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        throwOnError: true,
      })
      if (disposed || request.signal.aborted)
        return
      entries.value = parseAnnouncements(data, baseUrl)
      error.value = null
    }
    catch (caught) {
      if (disposed || request.signal.aborted)
        return
      // Announcements are optional. Hide stale entries when publication status cannot be verified.
      entries.value = []
      error.value = caught
    }
  }

  watch([() => toValue(client), () => toValue(locale)], () => {
    entries.value = []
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
    refresh,
  }
}

import * as v from 'valibot'

import { normalizeToolkitSlug } from '../services/composio'

export type ComposioCategoryId = 'mail' | 'notes' | 'dev' | 'other'
export type ComposioFilterId = 'all' | 'popular' | ComposioCategoryId

export interface ComposioCategoryOption {
  id: ComposioFilterId
  labelKey: string
}

export interface ComposioToolkitPresentation {
  /** Normalized toolkit slug, for example `github` or `googlecalendar`. */
  slug: string
  /** Monochrome brand icon from `@iconify-json/simple-icons`, used for solid-color backgrounds and fallbacks. */
  icon?: string
  /** Full-color brand icon from `@iconify-json/logos` when the icon pack defines a square mark. */
  iconColor?: string
  /** True when `iconColor` uses pure dark ink that needs `dark:invert` on dark surfaces. */
  invertInDark?: boolean
  category: ComposioCategoryId
  popular: boolean
  /** Curated localized summary key for well-known apps. */
  descriptionKey?: string
  /** Curated localized example chat prompt key for well-known apps. */
  exampleKey?: string
}

export interface ComposioKnownAppSummary {
  slug: string
  name: string
  isConnected: boolean
}

export interface ComposioConnectionRequestPayload {
  status: 'connection_requested' | 'already_connected'
  toolkit: string
  name: string
  reason: string
  followUpPrompt: string | null
}

const connectionRequestResultSchema = v.object({
  status: v.picklist(['connection_requested', 'already_connected']),
  toolkit: v.pipe(v.string(), v.minLength(1)),
  name: v.pipe(v.string(), v.minLength(1)),
  reason: v.string(),
  followUpPrompt: v.nullable(v.string()),
})

const recordedConnectionRequestSchema = v.union([
  v.pipe(v.string(), v.parseJson(), connectionRequestResultSchema),
  connectionRequestResultSchema,
])

export const COMPOSIO_FILTER_OPTIONS: readonly ComposioCategoryOption[] = [
  { id: 'all', labelKey: 'settings.pages.modules.composio.apps.filter-all' },
  { id: 'popular', labelKey: 'settings.pages.modules.composio.categories.popular' },
  { id: 'mail', labelKey: 'settings.pages.modules.composio.categories.mail' },
  { id: 'notes', labelKey: 'settings.pages.modules.composio.categories.notes' },
  { id: 'dev', labelKey: 'settings.pages.modules.composio.categories.dev' },
]

/**
 * Monochrome brand icons from `@iconify-json/simple-icons`.
 *
 * Used for solid-color background watermarks (via CSS mask and `currentColor`)
 * and as a fallback when `@iconify-json/logos` has no square mark for an app.
 * UnoCSS only emits icon classes written as static strings in scanned files.
 */
const BRAND_MONO_ICONS: Record<string, string> = {
  airtable: 'i-simple-icons:airtable',
  asana: 'i-simple-icons:asana',
  bitbucket: 'i-simple-icons:bitbucket',
  calendly: 'i-simple-icons:calendly',
  clickup: 'i-simple-icons:clickup',
  confluence: 'i-simple-icons:confluence',
  discord: 'i-simple-icons:discord',
  dropbox: 'i-simple-icons:dropbox',
  figma: 'i-simple-icons:figma',
  github: 'i-simple-icons:github',
  gitlab: 'i-simple-icons:gitlab',
  gmail: 'i-simple-icons:gmail',
  googlecalendar: 'i-simple-icons:googlecalendar',
  googledocs: 'i-simple-icons:googledocs',
  googledrive: 'i-simple-icons:googledrive',
  googlemeet: 'i-simple-icons:googlemeet',
  googlesheets: 'i-simple-icons:googlesheets',
  hubspot: 'i-simple-icons:hubspot',
  intercom: 'i-simple-icons:intercom',
  jira: 'i-simple-icons:jira',
  linear: 'i-simple-icons:linear',
  mailchimp: 'i-simple-icons:mailchimp',
  notion: 'i-simple-icons:notion',
  reddit: 'i-simple-icons:reddit',
  salesforce: 'i-simple-icons:salesforce',
  shopify: 'i-simple-icons:shopify',
  slack: 'i-simple-icons:slack',
  spotify: 'i-simple-icons:spotify',
  stripe: 'i-simple-icons:stripe',
  supabase: 'i-simple-icons:supabase',
  telegram: 'i-simple-icons:telegram',
  todoist: 'i-simple-icons:todoist',
  trello: 'i-simple-icons:trello',
  vercel: 'i-simple-icons:vercel',
  whatsapp: 'i-simple-icons:whatsapp',
  x: 'i-simple-icons:x',
  youtube: 'i-simple-icons:youtube',
  zendesk: 'i-simple-icons:zendesk',
  zoom: 'i-simple-icons:zoom',
}

/**
 * Full-color brand marks from `@iconify-json/logos`.
 *
 * Only square or near-square marks belong here (not wide horizontal wordmarks).
 */
const BRAND_COLOR_ICONS: Record<string, string> = {
  airtable: 'i-logos:airtable',
  asana: 'i-logos:asana-icon',
  bitbucket: 'i-logos:bitbucket',
  confluence: 'i-logos:confluence',
  discord: 'i-logos:discord-icon',
  dropbox: 'i-logos:dropbox',
  figma: 'i-logos:figma',
  github: 'i-logos:github-icon',
  gitlab: 'i-logos:gitlab-icon',
  gmail: 'i-logos:google-gmail',
  googlecalendar: 'i-logos:google-calendar',
  googledrive: 'i-logos:google-drive',
  googlemeet: 'i-logos:google-meet',
  intercom: 'i-logos:intercom-icon',
  jira: 'i-logos:jira',
  linear: 'i-logos:linear-icon',
  mailchimp: 'i-logos:mailchimp-freddie',
  notion: 'i-logos:notion-icon',
  reddit: 'i-logos:reddit-icon',
  salesforce: 'i-logos:salesforce',
  shopify: 'i-logos:shopify',
  slack: 'i-logos:slack-icon',
  spotify: 'i-logos:spotify-icon',
  supabase: 'i-logos:supabase-icon',
  telegram: 'i-logos:telegram',
  todoist: 'i-logos:todoist-icon',
  trello: 'i-logos:trello',
  vercel: 'i-logos:vercel-icon',
  whatsapp: 'i-logos:whatsapp-icon',
  youtube: 'i-logos:youtube-icon',
  zendesk: 'i-logos:zendesk-icon',
  zoom: 'i-logos:zoom-icon',
}

/** Logos whose SVG fills are pure dark ink and disappear on dark surfaces without inversion. */
const DARK_INK_COLOR_SLUGS = new Set([
  'github',
  'intercom',
  'linear',
  'vercel',
  'zendesk',
])

interface CuratedToolkitMeta {
  category: ComposioCategoryId
  popular?: boolean
  descriptionKey?: string
  exampleKey?: string
}

const CURATED_TOOLKITS: Record<string, CuratedToolkitMeta> = {
  gmail: {
    category: 'mail',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.gmail.description',
    exampleKey: 'settings.pages.modules.composio.catalog.gmail.example',
  },
  googlecalendar: {
    category: 'mail',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.googlecalendar.description',
    exampleKey: 'settings.pages.modules.composio.catalog.googlecalendar.example',
  },
  notion: {
    category: 'notes',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.notion.description',
    exampleKey: 'settings.pages.modules.composio.catalog.notion.example',
  },
  github: {
    category: 'dev',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.github.description',
    exampleKey: 'settings.pages.modules.composio.catalog.github.example',
  },
  slack: {
    category: 'dev',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.slack.description',
    exampleKey: 'settings.pages.modules.composio.catalog.slack.example',
  },
  linear: {
    category: 'dev',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.linear.description',
    exampleKey: 'settings.pages.modules.composio.catalog.linear.example',
  },
  todoist: {
    category: 'notes',
    popular: true,
    descriptionKey: 'settings.pages.modules.composio.catalog.todoist.description',
    exampleKey: 'settings.pages.modules.composio.catalog.todoist.example',
  },
  googledrive: { category: 'notes', popular: true },
  googledocs: { category: 'notes' },
  googlesheets: { category: 'notes' },
  googlemeet: { category: 'mail' },
  calendly: { category: 'mail' },
  zoom: { category: 'mail' },
  dropbox: { category: 'notes' },
  airtable: { category: 'notes' },
  asana: { category: 'notes' },
  trello: { category: 'notes' },
  clickup: { category: 'notes' },
  jira: { category: 'dev' },
  gitlab: { category: 'dev' },
  bitbucket: { category: 'dev' },
  confluence: { category: 'dev' },
  figma: { category: 'dev' },
  vercel: { category: 'dev' },
  supabase: { category: 'dev' },
  discord: { category: 'mail' },
  whatsapp: { category: 'mail' },
  telegram: { category: 'mail' },
}

const SLUG_ALIASES: Record<string, string> = {
  google_calendar: 'googlecalendar',
  google_drive: 'googledrive',
  google_docs: 'googledocs',
  google_sheets: 'googlesheets',
  google_meet: 'googlemeet',
  twitter: 'x',
}

const KNOWN_DISPLAY_NAMES: Record<string, string> = {
  gmail: 'Gmail',
  googlecalendar: 'Google Calendar',
  googledrive: 'Google Drive',
  googledocs: 'Google Docs',
  googlesheets: 'Google Sheets',
  googlemeet: 'Google Meet',
  notion: 'Notion',
  github: 'GitHub',
  gitlab: 'GitLab',
  slack: 'Slack',
  linear: 'Linear',
  todoist: 'Todoist',
  discord: 'Discord',
  figma: 'Figma',
  jira: 'Jira',
  dropbox: 'Dropbox',
  airtable: 'Airtable',
  asana: 'Asana',
  trello: 'Trello',
  spotify: 'Spotify',
  zoom: 'Zoom',
  x: 'X',
  youtube: 'YouTube',
}

function displayNameForToolkit(slug: string): string {
  const known = KNOWN_DISPLAY_NAMES[slug]
  if (known)
    return known
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part[0] ? `${part[0].toUpperCase()}${part.slice(1)}` : '')
    .join(' ') || slug
}

/**
 * Composio and model tool calls can emit underscored or legacy slugs such as
 * `google_calendar` or `twitter`; canonicalize them before catalog lookup.
 */
export function canonicalComposioSlug(slug: string): string {
  const normalized = normalizeToolkitSlug(slug)
  return SLUG_ALIASES[normalized] ?? normalized
}

export function composioBrandIconOf(slug: string): string | undefined {
  return BRAND_MONO_ICONS[canonicalComposioSlug(slug)]
}

export function composioBrandColorIconOf(slug: string): { icon: string, invertInDark: boolean } | undefined {
  const canonical = canonicalComposioSlug(slug)
  const icon = BRAND_COLOR_ICONS[canonical]
  if (!icon)
    return undefined
  return {
    icon,
    invertInDark: DARK_INK_COLOR_SLUGS.has(canonical),
  }
}

/** Uncurated slugs default to category `other` and `popular: false`. */
export function describeComposioToolkit(slug: string): ComposioToolkitPresentation {
  const canonical = canonicalComposioSlug(slug)
  const curated = CURATED_TOOLKITS[canonical]
  const category = curated?.category ?? 'other'
  const colorIcon = BRAND_COLOR_ICONS[canonical]

  return {
    slug: canonical,
    icon: BRAND_MONO_ICONS[canonical],
    iconColor: colorIcon,
    invertInDark: Boolean(colorIcon && DARK_INK_COLOR_SLUGS.has(canonical)),
    category,
    popular: Boolean(curated?.popular),
    descriptionKey: curated?.descriptionKey,
    exampleKey: curated?.exampleKey,
  }
}

/**
 * Resolves a toolkit request into the serialized connection-card contract shared
 * by the LLM tool and the in-chat widget.
 */
export function createComposioConnectionRequestPayload(input: {
  toolkit: string
  reason: string
  followUpPrompt?: string | null
  known?: ComposioKnownAppSummary
}): ComposioConnectionRequestPayload {
  const toolkit = canonicalComposioSlug(input.toolkit)
  return {
    status: input.known?.isConnected ? 'already_connected' : 'connection_requested',
    toolkit: input.known?.slug ?? toolkit,
    name: input.known?.name ?? displayNameForToolkit(toolkit),
    reason: input.reason.trim(),
    followUpPrompt: input.followUpPrompt?.trim() || null,
  }
}

/** Reads either a raw JSON string or already-parsed object stored on a chat tool result. */
export function parseComposioConnectionRequestResult(result: unknown): ComposioConnectionRequestPayload | undefined {
  const parsed = v.safeParse(recordedConnectionRequestSchema, result)
  return parsed.success ? parsed.output : undefined
}

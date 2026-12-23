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
  categoryLabelKey: string
  popular: boolean
  /** Curated localized summary key for well-known apps. */
  descriptionKey?: string
  /** Curated localized example chat prompt key for well-known apps. */
  exampleKey?: string
}

export const COMPOSIO_CATEGORY_LABEL_KEYS: Record<ComposioCategoryId, string> = {
  mail: 'settings.pages.modules.composio.categories.mail',
  notes: 'settings.pages.modules.composio.categories.notes',
  dev: 'settings.pages.modules.composio.categories.dev',
  other: 'settings.pages.modules.composio.categories.other',
}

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

/** Resolves a canonical slug used to look up brand icon and category metadata. */
export function canonicalComposioSlug(slug: string): string {
  const normalized = normalizeToolkitSlug(slug)
  return SLUG_ALIASES[normalized] ?? normalized
}

/** Returns the monochrome `@iconify-json/simple-icons` class for a Composio toolkit when available. */
export function composioBrandIconOf(slug: string): string | undefined {
  return BRAND_MONO_ICONS[canonicalComposioSlug(slug)]
}

/** Returns the full-color `@iconify-json/logos` class for a Composio toolkit when available. */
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

/** Returns curated category, icon, and copy keys for a Composio toolkit. */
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
    categoryLabelKey: COMPOSIO_CATEGORY_LABEL_KEYS[category],
    popular: Boolean(curated?.popular),
    descriptionKey: curated?.descriptionKey,
    exampleKey: curated?.exampleKey,
  }
}

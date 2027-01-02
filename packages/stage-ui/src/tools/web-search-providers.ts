import type { GenericSchema, InferOutput } from 'valibot'
import type { Schema } from 'xsschema'

import { z } from 'zod/v4'

import * as v from 'valibot'

/** Per-result snippet cap. Keeps a multi-result payload from flooding context. */
const DEFAULT_RESULT_CHARS = 800
/** Default result count when the model does not ask for a specific number. */
const DEFAULT_MAX_RESULTS = 5
/** Inclusive bounds for the result count. */
const MIN_MAX_RESULTS = 1
const MAX_MAX_RESULTS = 10

/**
 * A search hit, normalized from the provider response into the small shape this
 * tool renders. Optional fields are omitted (not carried as `undefined`) when
 * the provider does not supply them.
 */
export interface SearchResult {
  title: string
  url: string
  snippet: string
  score?: number
  ageHint?: string
  /** The icon that the site declares. The chat shows it on the card of the hit. */
  favicon?: string
}

/** The settings page text of one service's key field, as i18n keys. */
interface ApiKeyFieldCopy {
  label: string
  description: string
  placeholder: string
}

/** What every service declares. Each service supplies its own typed tool input. */
interface WebSearchProviderDeclaration<TInput extends { query: string }> {
  /** The name on the settings page. Brand names are not translated. */
  label: string
  /** The profile setting name under `web-search` that holds this service's key. */
  apiKeySetting: string
  apiKeyCopy: ApiKeyFieldCopy
  /** The tool parameters the model sees. `toJsonSchema` converts it. */
  parameters: Schema
  /** Validates the model's tool input before any request is sent. */
  parseInput: (input: unknown) => TInput
  /** Sends one search and returns the hits in the order the service ranked them. */
  search: (apiKey: string, input: TInput, signal: AbortSignal) => Promise<SearchResult[]>
}

/** One validated tool call, ready to send. */
interface PreparedWebSearch {
  query: string
  run: (apiKey: string, signal: AbortSignal) => Promise<SearchResult[]>
}

/**
 * One search service. The tool, the settings store, and the settings page read everything about a service from here.
 *
 * Every endpoint is fixed, never model-supplied, so the tool has no SSRF surface.
 * The model only controls the query and the filters that {@link parameters} declares.
 */
export interface WebSearchProviderDefinition extends Omit<WebSearchProviderDeclaration<{ query: string }>, 'parseInput' | 'search'> {
  /** Validates the model's tool input. Throws before any request when the input is invalid. */
  prepare: (input: unknown) => PreparedWebSearch
}

function defineProvider<TInput extends { query: string }>({ parseInput, search, ...declaration }: WebSearchProviderDeclaration<TInput>): WebSearchProviderDefinition {
  return {
    ...declaration,
    prepare(rawInput) {
      const input = parseInput(rawInput)
      return { query: input.query, run: (apiKey, signal) => search(apiKey, input, signal) }
    },
  }
}

function resultCount(maxResults: number | null): number {
  return maxResults ?? DEFAULT_MAX_RESULTS
}

function snippetOf(text: string): string {
  return text.slice(0, DEFAULT_RESULT_CHARS)
}

/**
 * Sends one search request and reads its JSON body.
 *
 * Errors use one taxonomy for every service, for example `web search failed: tavily 401: ...`.
 * The body of a failed response is cut to 200 characters, so a failing endpoint never dumps a full payload into the model context or logs.
 */
async function requestJson(provider: string, url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init)

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200)
    throw new Error(`web search failed: ${provider} ${response.status}${detail ? `: ${detail}` : ''}`)
  }

  // A 2xx with a non-JSON body (an HTML proxy page, a truncated response) would
  // otherwise throw an opaque SyntaxError.
  try {
    return await response.json()
  }
  catch {
    throw new Error(`web search failed: ${provider} returned a non-JSON response`)
  }
}

function parseResponse<TSchema extends GenericSchema>(provider: string, schema: TSchema, json: unknown): InferOutput<TSchema> {
  const parsed = v.safeParse(schema, json)
  if (!parsed.success)
    throw new Error(`web search failed: ${provider} returned an invalid response`)
  return parsed.output
}

function strictInput<TSchema extends GenericSchema<unknown, { query: string }>>(provider: string, schema: TSchema) {
  return (input: unknown): InferOutput<TSchema> => {
    const parsed = v.safeParse(schema, input)
    if (!parsed.success)
      throw new Error(`web search failed: ${provider} invalid input: ${v.summarize(parsed.issues)}`)
    if (!parsed.output.query.trim())
      throw new Error(`web search failed: ${provider} query must not be blank`)
    return parsed.output
  }
}

const maxResultsDescription = 'How many results to return (1-10), or null for the default of 5.'

// Every tool property is required. Null selects the default, because strict
// OpenAI-compatible providers reject tool schemas whose properties are missing
// from `required`.
const maxResultsParameter = v.pipe(
  v.nullable(v.pipe(v.number(), v.integer(), v.minValue(MIN_MAX_RESULTS), v.maxValue(MAX_MAX_RESULTS))),
  v.description(maxResultsDescription),
)

// --- Tavily ---

const tavilyParameters = z.object({
  query: z.string().min(2).max(400).describe('The search query. Be specific; this is sent to a web search engine.'),
  max_results: z.union([z.number().int().min(MIN_MAX_RESULTS).max(MAX_MAX_RESULTS), z.null()]).describe(maxResultsDescription),
  time_range: z.union([z.enum(['day', 'week', 'month', 'year']), z.null()]).describe('Restrict results to a recent time window when freshness matters, or null for no restriction.'),
  include_domains: z.union([z.array(z.string()).max(10), z.null()]).describe('Only return results from these domains, or null.'),
  exclude_domains: z.union([z.array(z.string()).max(10), z.null()]).describe('Never return results from these domains, or null.'),
})

const tavilyResponse = v.object({
  results: v.optional(v.unknown()),
})

interface TavilyHit { title?: string, url?: string, content?: string, score?: number, published_date?: string, favicon?: string }

const tavily = defineProvider<z.infer<typeof tavilyParameters>>({
  label: 'Tavily',
  apiKeySetting: 'api-key',
  apiKeyCopy: {
    label: 'settings.pages.modules.web-search.api-key',
    description: 'settings.pages.modules.web-search.api-key-description',
    placeholder: 'settings.pages.modules.web-search.api-key-placeholder',
  },
  parameters: tavilyParameters,
  // The JSON Schema does not validate Tavily input at runtime, so the result count is clamped instead.
  parseInput: input => input as z.infer<typeof tavilyParameters>,
  async search(apiKey, input, signal) {
    const body: Record<string, unknown> = {
      query: input.query,
      max_results: Math.min(Math.max(MIN_MAX_RESULTS, Math.trunc(resultCount(input.max_results))), MAX_MAX_RESULTS),
      search_depth: 'basic',
      include_favicon: true,
    }
    if (input.time_range)
      body.time_range = input.time_range
    if (input.include_domains?.length)
      body.include_domains = input.include_domains
    if (input.exclude_domains?.length)
      body.exclude_domains = input.exclude_domains

    const json = await requestJson('tavily', 'https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    })

    // A 2xx whose `results` is missing or not an array is treated as "no results".
    const results = v.is(tavilyResponse, json) && Array.isArray(json.results) ? json.results as TavilyHit[] : []
    return results.map(result => ({
      title: result.title ?? '',
      url: result.url ?? '',
      snippet: snippetOf(result.content ?? ''),
      ...(typeof result.score === 'number' ? { score: result.score } : {}),
      ...(result.published_date ? { ageHint: result.published_date } : {}),
      ...(result.favicon ? { favicon: result.favicon } : {}),
    }))
  },
})

// --- DeepSeek ---

const deepSeekQueryDescription = 'Search query, 1-128 Unicode characters, not blank. Supports site:, -site:, after:, before:, lang:, and quoted phrases.'

const deepSeekInput = v.strictObject({
  query: v.pipe(v.string(), v.minCodePoints(1), v.maxCodePoints(128), v.description(deepSeekQueryDescription)),
  max_results: maxResultsParameter,
})

const deepSeekResponse = v.object({
  results: v.array(v.object({
    title: v.string(),
    url: v.string(),
    summary: v.string(),
    date: v.nullable(v.string()),
    site_icon: v.nullable(v.string()),
  })),
})

const deepSeek = defineProvider<InferOutput<typeof deepSeekInput>>({
  label: 'DeepSeek',
  apiKeySetting: 'deepseek-api-key',
  apiKeyCopy: {
    label: 'settings.pages.modules.web-search.deepseek.api-key',
    description: 'settings.pages.modules.web-search.deepseek.api-key-description',
    placeholder: 'settings.pages.modules.web-search.deepseek.api-key-placeholder',
  },
  // NOTICE:
  // JSON Schema counts Unicode code points. Valibot minLength counts UTF-16 units.
  // Conversion alone uses length actions because code-point actions are unsupported.
  // Source: @valibot/to-json-schema 1.7, convertAction.
  // Remove this conversion schema when code-point actions are supported. Runtime validation keeps deepSeekInput.
  parameters: v.strictObject({
    ...deepSeekInput.entries,
    query: v.pipe(v.string(), v.minLength(1), v.maxLength(128), v.description(deepSeekQueryDescription)),
  }),
  parseInput: strictInput('deepseek', deepSeekInput),
  async search(apiKey, input, signal) {
    const json = await requestJson('deepseek', 'https://api.deepseek.com/v1/tools/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({ query: input.query, count: resultCount(input.max_results), need_content: false }),
      signal,
    })

    return parseResponse('deepseek', deepSeekResponse, json).results.slice(0, resultCount(input.max_results)).map(result => ({
      title: result.title,
      url: result.url,
      snippet: snippetOf(result.summary),
      ...(result.date ? { ageHint: result.date } : {}),
      ...(result.site_icon ? { favicon: result.site_icon } : {}),
    }))
  },
})

// --- Firecrawl ---
// https://docs.firecrawl.dev/api-reference/endpoint/search

/** Firecrawl `tbs` values for each time window of the tool input. */
const firecrawlTimeRanges = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' } as const

const domainListParameter = (description: string) => v.pipe(v.nullable(v.pipe(v.array(v.string()), v.maxLength(10))), v.description(description))

const firecrawlInput = v.strictObject({
  query: v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.description('The search query, up to 500 characters. Be specific; this is sent to a web search engine.')),
  max_results: maxResultsParameter,
  time_range: v.pipe(v.nullable(v.picklist(Object.keys(firecrawlTimeRanges) as Array<keyof typeof firecrawlTimeRanges>)), v.description('Restrict results to a recent time window when freshness matters, or null for no restriction.')),
  include_domains: domainListParameter('Only return results from these hostnames, or null. Do not combine with exclude_domains.'),
  exclude_domains: domainListParameter('Never return results from these hostnames, or null. Do not combine with include_domains.'),
})

const firecrawlResponse = v.object({
  data: v.object({
    web: v.optional(v.array(v.object({
      title: v.optional(v.string(), ''),
      url: v.string(),
      description: v.optional(v.string(), ''),
    })), []),
  }),
})

const firecrawl = defineProvider<InferOutput<typeof firecrawlInput>>({
  label: 'Firecrawl',
  apiKeySetting: 'firecrawl-api-key',
  apiKeyCopy: {
    label: 'settings.pages.modules.web-search.firecrawl.api-key',
    description: 'settings.pages.modules.web-search.firecrawl.api-key-description',
    placeholder: 'settings.pages.modules.web-search.firecrawl.api-key-placeholder',
  },
  parameters: firecrawlInput,
  parseInput(input) {
    const parsed = strictInput('firecrawl', firecrawlInput)(input)
    // Firecrawl rejects a request that sets both lists.
    if (parsed.include_domains?.length && parsed.exclude_domains?.length)
      throw new Error('web search failed: firecrawl invalid input: include_domains and exclude_domains cannot both be set')
    return parsed
  },
  async search(apiKey, input, signal) {
    const body: Record<string, unknown> = { query: input.query, limit: resultCount(input.max_results) }
    if (input.time_range)
      body.tbs = firecrawlTimeRanges[input.time_range]
    if (input.include_domains?.length)
      body.includeDomains = input.include_domains
    if (input.exclude_domains?.length)
      body.excludeDomains = input.exclude_domains

    const json = await requestJson('firecrawl', 'https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    })

    return parseResponse('firecrawl', firecrawlResponse, json).data.web.slice(0, resultCount(input.max_results)).map(result => ({
      title: result.title,
      url: result.url,
      snippet: snippetOf(result.description),
    }))
  },
})

// --- Jina ---
// https://jina.ai/reader (Search API) and https://docs.jina.ai/openapi.json (`/search`)

const jinaInput = v.strictObject({
  query: v.pipe(v.string(), v.minLength(1), v.maxLength(400), v.description('The search query. Be specific; this is sent to a web search engine.')),
  max_results: maxResultsParameter,
  include_domains: domainListParameter('Only return results from these sites, or null.'),
})

const jinaResponse = v.object({
  data: v.array(v.object({
    title: v.optional(v.string(), ''),
    url: v.string(),
    description: v.optional(v.string(), ''),
    publishedTime: v.optional(v.nullable(v.string())),
  })),
})

const jina = defineProvider<InferOutput<typeof jinaInput>>({
  label: 'Jina',
  apiKeySetting: 'jina-api-key',
  apiKeyCopy: {
    label: 'settings.pages.modules.web-search.jina.api-key',
    description: 'settings.pages.modules.web-search.jina.api-key-description',
    placeholder: 'settings.pages.modules.web-search.jina.api-key-placeholder',
  },
  parameters: jinaInput,
  parseInput: strictInput('jina', jinaInput),
  async search(apiKey, input, signal) {
    const body: Record<string, unknown> = { q: input.query, num: resultCount(input.max_results) }
    if (input.include_domains?.length)
      body.site = input.include_domains

    const json = await requestJson('jina', 'https://s.jina.ai/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json',
        'authorization': `Bearer ${apiKey}`,
        // Titles, links, and descriptions only. Without it, Jina reads every page and bills the page text.
        'x-respond-with': 'no-content',
      },
      body: JSON.stringify(body),
      signal,
    })

    return parseResponse('jina', jinaResponse, json).data.slice(0, resultCount(input.max_results)).map(result => ({
      title: result.title,
      url: result.url,
      snippet: snippetOf(result.description),
      ...(result.publishedTime ? { ageHint: result.publishedTime } : {}),
    }))
  },
})

/**
 * Every search service, in the order the settings page lists them.
 * The key of each entry is the value stored in the `web-search.provider` setting.
 */
export const webSearchProviders = {
  tavily,
  deepseek: deepSeek,
  firecrawl,
  jina,
} satisfies Record<string, WebSearchProviderDefinition>

/** The search service selected independently of the chat model. */
export type WebSearchProvider = keyof typeof webSearchProviders

/** The service used when none is selected, or when the stored one is unknown to this client. */
export const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProvider = 'tavily'

/**
 * The service that a stored `web-search.provider` value selects.
 *
 * A setting synced from a newer client can name a service this client does not know. That value selects the default service.
 */
export function webSearchProviderIdOf(provider: string): WebSearchProvider {
  return Object.hasOwn(webSearchProviders, provider) ? provider as WebSearchProvider : DEFAULT_WEB_SEARCH_PROVIDER
}

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import * as v from 'valibot'

import { textContent } from './content'
import { requireDescriptor } from './tool-descriptors'
import { SourceScope } from './webstorm-source'

const limit = 8
const searchResult = v.object({
  items: v.array(v.unknown()),
  more: v.optional(v.boolean()),
  partialResultReason: v.nullish(v.string()),
})
const searchSchema = v.object({
  q: v.object({ type: v.literal('string') }),
  paths: v.object({ type: v.literal('array'), items: v.object({ type: v.literal('string') }) }),
  include_external: v.object({ type: v.literal('boolean') }),
  limit: v.object({ type: v.literal('integer') }),
})

const referenceSchema = v.object({
  filePath: v.object({ type: v.literal('string') }),
  line: v.object({ type: v.literal('integer') }),
  column: v.object({ type: v.literal('integer') }),
})
const referenceResult = v.object({
  symbolInfo: v.nullish(v.object({
    declarationText: v.string(),
    name: v.nullish(v.string()),
    declarationFile: v.nullish(v.string()),
    declarationLine: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(1))),
  })),
  documentation: v.string(),
  partialResultReason: v.nullish(v.string()),
})

const symbol = z.string().max(128).regex(/^[$A-Z_][$\w]*$/i)
const referenceInput = z.strictObject({
  filePath: z.string().min(1).max(512).describe('Path relative to the configured source directory, with forward slashes.'),
  line: z.number().int().positive(),
  column: z.number().int().positive().describe('One-based UTF-16 column inside the identifier.'),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).describe('Lowercase SHA-256 of the saved reference file bytes.'),
  symbol,
})

type Reference = NonNullable<Awaited<ReturnType<SourceScope['bindReference']>>>
type Lookup = { name: 'search_symbol', symbol: string } | { name: 'get_symbol_info', reference: Reference }

/** One request owns one session. Never share an IDE client between projects or cache a result across calls. */
async function request(endpoint: URL, source: SourceScope, lookup: Lookup, signal: AbortSignal) {
  const client = new Client({ name: 'airi-symbol-search', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(endpoint, {
    // End the HTTP connection after each response. Later sessions do not reuse an IDE socket pending closure.
    requestInit: { headers: { IJ_MCP_SERVER_PROJECT_PATH: source.project, Connection: 'close' } },
    // The SDK also sends notifications and opens a separate event stream outside the request signal.
    fetch: async (url, init) => {
      if (String(url) !== endpoint.href)
        throw new Error('Unexpected WebStorm address.')
      const deadline = init?.method === 'DELETE' ? AbortSignal.timeout(500) : signal
      const response = await fetch(endpoint, {
        ...init,
        redirect: 'error',
        signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      })
      if (!response.body)
        return response

      let remaining = 1_048_576
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength
          if (remaining < 0)
            throw new Error('The WebStorm response exceeded the size limit.')
          controller.enqueue(chunk)
        },
      }))
      return new Response(body, { status: response.status, headers: response.headers })
    },
  })
  try {
    await client.connect(transport, { signal })
    if (client.getServerVersion()?.name !== 'WebStorm MCP Server')
      throw new Error('Expected WebStorm.')

    // Inspect only the required capability. Do not compile schemas for unrelated IDE tools.
    const catalog = await client.request({ method: 'tools/list' }, ListToolsResultSchema, { signal })
    const tools = catalog.tools.filter(tool => tool.name === lookup.name)
    const schema = lookup.name === 'search_symbol' ? searchSchema : referenceSchema
    if (catalog.nextCursor != null || tools.length !== 1 || tools[0].annotations?.readOnlyHint !== true
      || tools[0].annotations.destructiveHint === true || tools[0].annotations.openWorldHint === true
      || tools[0].inputSchema.required?.some(name => !Object.hasOwn(schema.entries, name))
      || !v.is(schema, tools[0].inputSchema.properties)) {
      throw new Error('WebStorm did not advertise the requested read tool.')
    }

    await source.checkBinding()
    if (lookup.name === 'get_symbol_info' && !await lookup.reference.stillMatches())
      throw new Error('The reference changed.')
    const args = lookup.name === 'get_symbol_info'
      ? lookup.reference.position
      : { q: lookup.symbol, paths: [`${source.scope}/**`], include_external: false, limit }
    const result = await client.callTool({ name: lookup.name, arguments: args }, undefined, { signal })
    if (result.isError)
      throw new Error('WebStorm lookup failed.')
    return result.structuredContent
  }
  finally {
    // Termination is best effort. A disconnected IDE cannot acknowledge the session close.
    await transport.terminateSession().catch(() => {})
    await client.close()
  }
}

type Match = NonNullable<Awaited<ReturnType<SourceScope['match']>>>
type Origin = 'webstorm.search_symbol' | 'webstorm.get_symbol_info'

function evidence(source: Origin, matches: Match[], partial: boolean, reference?: z.infer<typeof referenceInput>) {
  const summary = matches.length
    ? 'WebStorm candidates with matching names on disk, relative to the configured source directory:'
    : 'No WebStorm candidate matched the saved text. The symbol can still exist.'
  const coverage = partial ? 'Some results are incomplete or filtered.' : 'Search coverage is unknown.'
  const lines = matches.map(match => `${match.filePath}:${match.line}:${match.column} sha256=${match.sha256}`)
  return {
    content: [textContent([summary, ...lines, coverage, 'The index revision is unknown.'].join('\n'))],
    structuredContent: {
      status: matches.length ? 'candidates' : 'no_candidate',
      source,
      coverage: partial ? 'partial' : 'unknown',
      indexRevision: 'unknown',
      pathBase: 'source_scope',
      diskCheck: reference ? 'reference_hash_and_name_text' : 'declaration_name_text',
      ...(reference ? { reference } : {}),
      matches,
    },
  }
}

function unavailable(source: Origin) {
  // Source paths, response text and transport errors stay private.
  return {
    isError: true,
    content: [textContent('WebStorm lookup is unavailable. Check the connection, directory and saved coordinates.')],
    structuredContent: { status: 'unavailable', source, coverage: 'unknown', matches: [] },
  }
}

async function search(endpoint: URL, source: SourceScope, name: string, signal: AbortSignal) {
  const origin = 'webstorm.search_symbol'
  try {
    await source.checkBinding()
    const result = v.parse(searchResult, await request(endpoint, source, { name: 'search_symbol', symbol: name }, signal))
    const matches: Match[] = []
    let partial = Boolean(result.more || result.partialResultReason != null || result.items.length > limit)
    for (const item of result.items.slice(0, limit)) {
      signal.throwIfAborted()
      // One unreadable file does not invalidate a separate match. Never combine two versions of the same file.
      const match = await source.match(item, name).catch(() => undefined)
      if (match && matches.some(row => row.filePath === match.filePath && row.sha256 !== match.sha256))
        return unavailable(origin)
      if (match && !matches.some(row => row.filePath === match.filePath && row.line === match.line && row.column === match.column))
        matches.push(match)
      else
        partial = true
    }
    await source.checkBinding()
    signal.throwIfAborted()
    return evidence(origin, matches, partial)
  }
  catch {
    return unavailable(origin)
  }
}

async function resolveReference(endpoint: URL, source: SourceScope, input: z.infer<typeof referenceInput>, signal: AbortSignal) {
  const origin = 'webstorm.get_symbol_info'
  try {
    await source.checkBinding()
    const reference = await source.bindReference(input)
    if (!reference)
      return unavailable(origin)
    const result = v.parse(referenceResult, await request(endpoint, source, { name: 'get_symbol_info', reference }, signal))
    signal.throwIfAborted()
    const target = result.symbolInfo
    const match = target?.declarationFile && target.declarationLine && target.name === input.symbol
      ? await source.matchTarget(target.declarationFile, target.declarationLine, input.symbol)
      : undefined
    await source.checkBinding()
    if (!await reference.stillMatches())
      return unavailable(origin)
    signal.throwIfAborted()
    if (!match)
      return evidence(origin, [], true, input)
    return evidence(origin, [match], result.partialResultReason != null, input)
  }
  catch {
    return unavailable(origin)
  }
}

/** Only the operator supplies the project and the loopback port. No other IDE tools enter this catalog. */
export async function createWebStormServer(options: { project: string, scope: string, port: string }) {
  if (!/^[1-9]\d{3,4}$/.test(options.port) || Number(options.port) < 1024 || Number(options.port) > 65535)
    throw new Error('Invalid WebStorm port.')
  const endpoint = new URL(`http://127.0.0.1:${options.port}/stream`)
  const source = await SourceScope.bind(options.project, options.scope)
  const server = new McpServer({ name: 'AIRI WebStorm Search', version: '1.0.0' })
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  const find = requireDescriptor('coding_search_symbol')
  server.registerTool(find.canonicalName, {
    description: find.summary,
    annotations,
    inputSchema: z.strictObject({ symbol }),
  }, async (input, extra) => search(endpoint, source, input.symbol, AbortSignal.any([extra.signal, AbortSignal.timeout(15_000)])))

  const resolve = requireDescriptor('coding_resolve_reference')
  server.registerTool(resolve.canonicalName, {
    description: resolve.summary,
    annotations,
    inputSchema: referenceInput,
  }, async (input, extra) => resolveReference(endpoint, source, input, AbortSignal.any([extra.signal, AbortSignal.timeout(15_000)])))
  return server
}

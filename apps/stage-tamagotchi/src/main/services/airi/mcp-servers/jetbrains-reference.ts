import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'

import type { SavedSource } from './saved-source-scope'

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'

import * as v from 'valibot'

import { McpClient } from './client'
import { SavedSourceScope } from './saved-source-scope'
import { createTransport } from './transport'

const deadlineMs = 15_000
const nativeTool = 'get_symbol_info'
const offset = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_048_576))
const request = v.strictObject({
  filePath: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  position: v.strictObject({ line: offset, character: offset }),
  revision: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
})

const nativeInput = v.object({
  filePath: v.object({ type: v.literal('string') }),
  line: v.object({ type: v.literal('integer') }),
  column: v.object({ type: v.literal('integer') }),
})

const nativeResult = v.object({
  partialResultReason: v.nullish(v.string()),
  symbolInfo: v.nullish(v.object({
    name: v.nullish(v.pipe(v.string(), v.maxLength(128), v.regex(/^[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*$/u))),
    declarationFile: v.nullish(v.pipe(v.string(), v.maxLength(1024))),
    declarationLine: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1_048_576))),
  })),
})

const declaration = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+|abstract\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*)(?![\\$\p{ID_Continue}\u200C\u200D])/u

type Status = 'resolved' | 'ambiguous' | 'partial' | 'stale' | 'unavailable'
type Reason = 'invalid_request' | 'scope_unavailable' | 'source_changed' | 'unsupported_position'
  | 'provider_unavailable' | 'index_partial' | 'no_bounded_candidate' | 'target_changed'

function anchor(saved: SavedSource, line: number, character: number, length: number) {
  return {
    filePath: saved.filePath,
    range: { start: { line, character }, end: { line, character: character + length } },
    revision: saved.revision,
  }
}

type Anchor = ReturnType<typeof anchor>

function evidence(status: Status, reason?: Reason, source?: Anchor, candidates: Anchor[] = []) {
  return {
    provider: 'webstorm',
    status,
    indexRevision: 'unknown',
    ...(reason ? { reason } : {}),
    ...(source ? { source } : {}),
    candidates,
  }
}

function sourceAnchor(saved: SavedSource, position: v.InferOutput<typeof request>['position']) {
  const line = saved.lines[position.line]
  if (!line || line.includes('\\u'))
    return

  for (const match of line.matchAll(/[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*/gu)) {
    const end = match.index + match[0].length
    if (position.character >= match.index && position.character < end)
      return anchor(saved, position.line, match.index, match[0].length)
  }
}

function targetAnchor(saved: SavedSource, name: string, line: number) {
  const text = saved.lines[line]
  const match = text === undefined ? undefined : declaration.exec(text)
  if (match?.[1] === name)
    return anchor(saved, line, match[0].length - name.length, name.length)
}

function restrictedFetch(endpoint: URL, signal: AbortSignal): FetchLike {
  return async (url, init) => {
    if (String(url) !== endpoint.href)
      throw new Error('The IDE address changed.')

    // Bound the SDK's notifications and event stream as well as its requests.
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
          throw new Error('The IDE response is too large.')
        controller.enqueue(chunk)
      },
    }))
    return new Response(body, { status: response.status, headers: response.headers })
  }
}

async function verifyProvider(client: McpClient, options: RequestOptions) {
  if (client.getServerVersion()?.name !== 'WebStorm MCP Server')
    throw new Error('Expected the WebStorm MCP server.')

  // Discover the required tool without installing the IDE's tool schemas in the Host catalog.
  const catalog = await client.request({ method: 'tools/list' }, ListToolsResultSchema, options)
  const tools = catalog.tools.filter(tool => tool.name === nativeTool)
  const tool = tools[0]
  if (catalog.nextCursor !== undefined || tools.length !== 1 || !tool || tool.annotations?.readOnlyHint !== true
    || tool.annotations.destructiveHint === true || tool.annotations.openWorldHint === true
    || tool.inputSchema.required?.some(key => !Object.hasOwn(nativeInput.entries, key))
    || !v.is(nativeInput, tool.inputSchema.properties)) {
    throw new Error('WebStorm did not advertise the expected read-only lookup.')
  }
}

/**
 * Reads one reference from an operator-bound project. This function does not register a tool.
 * Ranges anchor names in the saved files. WebStorm does not attest to the index revision.
 */
export async function inspectJetBrainsReference(
  binding: { project: string, scope: string, port: string },
  value: unknown,
  callerSignal?: AbortSignal,
) {
  const parsed = v.safeParse(request, value)
  const port = Number(binding.port)
  if (!parsed.success || !/^[1-9]\d{3,4}$/.test(binding.port) || port < 1024 || port > 65535)
    return evidence('unavailable', 'invalid_request')

  const input = parsed.output
  let scope: SavedSourceScope
  let saved: SavedSource | undefined
  try {
    scope = await SavedSourceScope.bind(binding.project, binding.scope)
    saved = await scope.read(input.filePath)
  }
  catch {
    return evidence('unavailable', 'scope_unavailable')
  }
  if (!saved)
    return evidence('unavailable', 'scope_unavailable')
  if (saved.revision !== input.revision)
    return evidence('stale', 'source_changed')
  const source = sourceAnchor(saved, input.position)
  if (!source)
    return evidence('unavailable', 'unsupported_position')

  const deadline = AbortSignal.timeout(deadlineMs)
  const signal = callerSignal ? AbortSignal.any([deadline, callerSignal]) : deadline
  if (signal.aborted)
    return evidence('unavailable', 'provider_unavailable')

  const endpoint = new URL(`http://127.0.0.1:${port}/stream`)
  const transport = createTransport({
    url: endpoint.href,
    headers: { IJ_MCP_SERVER_PROJECT_PATH: scope.projectHeader, Connection: 'close' },
  }, restrictedFetch(endpoint, signal))
  const client = new McpClient({ name: 'airi:local-reference-inspection', version: '1.0.0' })
  const options = { signal, timeout: deadlineMs, maxTotalTimeout: deadlineMs }

  try {
    await client.connect(transport, options)
    await verifyProvider(client, options)
    await scope.checkBinding()
    if (!await scope.stillMatches(saved))
      return evidence('stale', 'source_changed')
    signal.throwIfAborted()

    // The MCP tool takes one-based offsets. The evidence contract uses zero-based UTF-16.
    const result = await client.callTool({
      name: nativeTool,
      arguments: {
        filePath: `${scope.scope}/${saved.filePath}`,
        line: input.position.line + 1,
        column: input.position.character + 1,
      },
    }, undefined, options)
    signal.throwIfAborted()

    const info = result.isError ? undefined : v.safeParse(nativeResult, result.structuredContent)
    const target = info?.success ? info.output.symbolInfo : undefined
    const targetFile = target?.declarationFile
      ? await scope.readProjectPath(target.declarationFile).catch(() => undefined)
      : undefined
    // The returned declaration name can differ from the alias at the source.
    const candidate = targetFile && target?.name && target.declarationLine
      ? targetAnchor(targetFile, target.name, target.declarationLine - 1)
      : undefined

    await scope.checkBinding()
    if (!await scope.stillMatches(saved))
      return evidence('stale', 'source_changed')
    if (candidate && targetFile && !await scope.stillMatches(targetFile))
      return evidence('stale', 'target_changed')
    signal.throwIfAborted()
    if (!info?.success)
      return evidence('unavailable', 'provider_unavailable')
    if (!candidate)
      return evidence('partial', 'no_bounded_candidate', source)
    if (info.output.partialResultReason != null)
      return evidence('partial', 'index_partial', source, [candidate])
    return evidence('resolved', undefined, source, [candidate])
  }
  catch {
    return evidence('unavailable', 'provider_unavailable')
  }
  finally {
    if (transport instanceof StreamableHTTPClientTransport)
      await transport.terminateSession().catch(() => {})
    await client.close().catch(() => {})
  }
}

import process from 'node:process'

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebStormServer } from './webstorm'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse())
    await close()
})

const symbol = 'formatEntry'
const code = '/** Public summary */\r\nexport function formatEntry() {\r\n  return "private body"\r\n}'
const candidate = { filePath: 'src\\entry.ts', startLine: 1, startColumn: 1, endLine: 4, endColumn: 2 }
const lookup = { name: 'coding_search_symbol', arguments: { symbol } }
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

async function fixture() {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'airi-webstorm-')))
  cleanups.push(() => rm(project, { force: true, recursive: true }))
  const root = join(project, 'src')
  await mkdir(root)
  const file = join(root, 'entry.ts')
  await writeFile(file, code)

  const tool = {
    name: 'search_symbol',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        include_external: { type: 'boolean' },
        limit: { type: 'integer' },
      },
    },
  }
  const ide = {
    name: 'WebStorm MCP Server',
    catalog: [tool, {
      name: 'get_symbol_info',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['filePath', 'line', 'column'],
        properties: { filePath: { type: 'string' }, line: { type: 'integer' }, column: { type: 'integer' } },
      },
    }],
    redirect: false,
    result: { items: [candidate] } as unknown,
    call: vi.fn(async (_input: unknown): Promise<{ content: { type: string, text: string }[], structuredContent: unknown }> =>
      ({ content: [{ type: 'text', text: 'private IDE text' }], structuredContent: ide.result })),
    projects: new Set<string | undefined>(),
    requests: [] as string[],
  }

  // A real HTTP boundary covers the SDK handshake, project headers, cancellation and cleanup.
  const http = createServer(async (req, res) => {
    ide.requests.push(`${req.method} ${req.url}`)
    ide.projects.add(req.headersDistinct.ij_mcp_server_project_path?.[0])
    if (ide.redirect)
      return res.writeHead(307, { location: '/elsewhere' }).end()
    if (req.method !== 'POST')
      return res.writeHead(req.method === 'DELETE' ? 204 : 405).end()

    let body = ''
    for await (const chunk of req)
      body += chunk
    const { id, method, params } = JSON.parse(body)
    if (id == null)
      return res.writeHead(202).end()

    let result: unknown
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, serverInfo: { name: ide.name, version: '1' }, capabilities: { tools: {} } }
    }
    else if (method === 'tools/list') {
      result = { tools: ide.catalog }
    }
    else {
      result = await ide.call(params)
    }

    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'isolated-session' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  cleanups.push(async () => {
    http.close()
    http.closeAllConnections()
    await once(http, 'close')
  })
  const address = http.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing fixture port.')

  const options = { project, scope: 'src', port: String(address.port) }
  const server = await createWebStormServer(options)
  const client = new Client({ name: 'test', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  cleanups.push(async () => {
    await client.close()
    await server.close()
  })
  return { client, ide, file, root, project, options, tool }
}

describe('scoped WebStorm symbol lookup', () => {
  it('selects only scoped read tools on the separate stdio entry point', async () => {
    const { options } = await fixture()
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/bin/webstorm.ts', '--webstorm-project', options.project, '--webstorm-scope', options.scope, '--webstorm-port', options.port],
      stderr: 'pipe',
    })
    const client = new Client({ name: 'test', version: '1' })
    try {
      await client.connect(transport)
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(['coding_search_symbol', 'coding_resolve_reference'])
      expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'candidates' })
    }
    finally {
      await client.close()
    }
  }, 15_000)

  it('reports only a saved name location and byte hash, with uncertain coverage', async () => {
    const { client, ide, project, file } = await fixture()
    const result = await client.callTool(lookup)
    expect(ide.call).toHaveBeenCalledWith({ name: 'search_symbol', arguments: { q: symbol, paths: ['src/**'], include_external: false, limit: 8 } })
    expect(ide.projects).toEqual(new Set([project.replaceAll('\\', '/')]))
    expect(ide.requests).toContain('DELETE /stream')
    expect(result.structuredContent).toEqual({
      source: 'webstorm.search_symbol',
      status: 'candidates',
      pathBase: 'source_scope',
      coverage: 'unknown',
      indexRevision: 'unknown',
      diskCheck: 'declaration_name_text',
      matches: [{ filePath: 'entry.ts', line: 2, column: 17, sha256: digest(code) }],
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain(project.replaceAll('\\', '/'))
    await writeFile(file, code.replace('private', 'changed'))
    expect((await client.callTool(lookup)).structuredContent).toMatchObject({ matches: [{ sha256: digest(code.replace('private', 'changed')) }] })
  })

  it('keeps indexing and truncation warnings without passing through the IDE response', async () => {
    const { client, ide } = await fixture()
    for (const fields of [{ more: true }, { partialResultReason: 'private message' }]) {
      ide.result = { items: [candidate], ...fields }
      const result = await client.callTool(lookup)
      expect(result.structuredContent).toMatchObject({ status: 'candidates', coverage: 'partial' })
      expect(JSON.stringify(result)).not.toContain('private')
    }
    ide.result = { items: [] }
    expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'no_candidate', coverage: 'unknown' })
    ide.result = {}
    expect((await client.callTool(lookup)).isError).toBe(true)
  })

  it('rejects out-of-scope paths, aliases and unsupported or stale spans', async () => {
    const { client, ide, file, project, root } = await fixture()
    const outside = join(project, 'outside.ts')
    await writeFile(outside, code)
    await link(outside, join(root, 'hard.ts'))
    await symlink(project, join(root, 'alias'), 'junction')
    const paths = ['outside.ts', 'src/../outside.ts', 'src/alias/outside.ts', 'src/hard.ts', outside, 'src//entry.ts', 'src/.hidden.ts', 'src/entry.ts:more.ts']
    ide.result = { items: paths.map(filePath => ({ ...candidate, filePath })) }
    expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'no_candidate', coverage: 'partial', matches: [] })
    ide.result = { items: [{ ...candidate, startLine: null }, { ...candidate, endLine: 2, endColumn: 19 }, { ...candidate, startLine: 3 }] }
    expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'no_candidate' })
    ide.result = { items: [candidate] }
    for (const replacement of ['formatEntryExtra', 'formatEntry\\u0031', 'other(formatEntry', 'FormatEntry']) {
      await writeFile(file, code.replace(symbol, replacement))
      expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'no_candidate' })
    }
  })

  it('refuses invalid input and changed directory identities without calling WebStorm', async () => {
    const { client, ide, options, root } = await fixture()
    for (const invalid of [{ scope: '../src' }, { scope: '*' }, { project: 'relative' }, { port: '0' }, { port: '1234/other' }])
      await expect(createWebStormServer({ ...options, ...invalid })).rejects.toThrow()
    for (const args of [{ symbol, paths: ['*'] }, { symbol: 'bad name' }, { symbol, project: 'elsewhere' }])
      expect((await client.callTool({ ...lookup, arguments: args })).isError).toBe(true)
    await rename(root, join(options.project, 'old'))
    await mkdir(root)
    expect((await client.callTool(lookup)).isError).toBe(true)
    expect(ide.requests).toHaveLength(0)
  })

  it('refuses unrecognized capability metadata and redirects before search', async () => {
    const { client, ide, tool } = await fixture()
    ide.name = 'Other IDE'
    expect((await client.callTool(lookup)).isError).toBe(true)
    ide.name = 'WebStorm MCP Server'
    tool.annotations.destructiveHint = true
    expect((await client.callTool(lookup)).isError).toBe(true)
    tool.annotations.destructiveHint = false
    tool.inputSchema.properties.paths.items.type = 'object'
    expect((await client.callTool(lookup)).isError).toBe(true)
    ide.redirect = true
    expect((await client.callTool(lookup)).isError).toBe(true)
    expect(ide.requests.some(path => path.includes('elsewhere'))).toBe(false)
    expect(ide.call).not.toHaveBeenCalled()
  })

  it('accepts a range that starts on a variable name, not in its initializer', async () => {
    const { client, ide, file } = await fixture()
    const content = 'export const formatEntry = () => formatEntry()'
    await writeFile(file, content)
    const range = { ...candidate, startColumn: 14, endLine: 1, endColumn: content.length + 1 }
    ide.result = { items: [range, { ...range, startColumn: content.lastIndexOf(symbol) + 1 }] }
    expect((await client.callTool(lookup)).structuredContent).toMatchObject({
      coverage: 'partial',
      matches: [{ line: 1, column: 14, sha256: digest(content) }],
    })
  })

  it('cancels a pending lookup and uses a new session for the next call', async () => {
    const { client, ide } = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    ide.call.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { content: [], structuredContent: { items: [candidate] } }
    })
    const controller = new AbortController()
    const pending = client.callTool(lookup, undefined, { signal: controller.signal })
    try {
      await entered.promise
      controller.abort()
      await expect(pending).rejects.toThrow()
      await vi.waitFor(() => expect(ide.requests).toContain('DELETE /stream'))
      expect(ide.call).toHaveBeenCalledTimes(1)
      expect((await client.callTool(lookup)).structuredContent).toMatchObject({ status: 'candidates' })
    }
    finally {
      release.resolve()
    }
  })
})

const usage = 'const result = formatEntry()'
const reference = {
  name: 'coding_resolve_reference',
  arguments: { symbol, filePath: 'use.ts', line: 1, column: 17, sha256: digest(usage) },
}
const info = {
  name: symbol,
  declarationText: 'private declaration',
  declarationFile: 'src/entry.ts',
  declarationLine: 2,
}
const resolution = { documentation: 'private documentation', symbolInfo: info, partialResultReason: 'private diagnostic' }

describe('scoped WebStorm reference lookup', () => {
  it('returns the scoped candidate with both disk hashes and no IDE prose', async () => {
    const { client, ide, root } = await fixture()
    await writeFile(join(root, 'use.ts'), usage)
    ide.result = resolution
    const result = await client.callTool(reference)
    expect(ide.call).toHaveBeenCalledWith({ name: 'get_symbol_info', arguments: { filePath: 'src/use.ts', line: 1, column: 17 } })
    expect(result.structuredContent).toMatchObject({
      status: 'candidates',
      source: 'webstorm.get_symbol_info',
      coverage: 'partial',
      indexRevision: 'unknown',
      reference: reference.arguments,
      matches: [{ filePath: 'entry.ts', line: 2, column: 17, sha256: digest(code) }],
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain(usage)
  })

  it('rejects a wrong digest, spelling, position or directory before contacting the IDE', async () => {
    const { client, ide, root, project } = await fixture()
    await writeFile(join(root, 'use.ts'), usage)
    await writeFile(join(project, 'use.ts'), usage)
    for (const invalid of [{ sha256: digest(code) }, { symbol: 'format' }, { column: 15 }, { line: 2 }, { filePath: '../use.ts' }]) {
      const result = await client.callTool({ ...reference, arguments: { ...reference.arguments, ...invalid } })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toMatchObject({ matches: [] })
    }
    expect(ide.requests).toHaveLength(0)
  })

  it('does not publish aliases, prose, stale names or out-of-scope declarations', async () => {
    const { client, ide, root, project } = await fixture()
    await writeFile(join(root, 'use.ts'), usage)
    await writeFile(join(project, 'entry.ts'), code)
    for (const target of [null, { ...info, name: 'other' }, { ...info, declarationLine: 1 }, { ...info, declarationFile: 'entry.ts' }]) {
      ide.result = { ...resolution, symbolInfo: target }
      const result = await client.callTool(reference)
      expect(result.structuredContent).toMatchObject({ matches: [] })
      expect(JSON.stringify(result)).not.toContain('private')
    }
  })

  it.each([true, false])('rejects changes to the reference while the lookup is pending (target present: %s)', async (found) => {
    const { client, ide, root } = await fixture()
    const file = join(root, 'use.ts')
    await writeFile(file, usage)
    ide.call.mockImplementationOnce(async () => {
      await writeFile(file, `${usage} // saved again`)
      return { content: [], structuredContent: { ...resolution, symbolInfo: found ? info : null } }
    })
    const result = await client.callTool(reference)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'unavailable', matches: [] })
  })
})

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { execPath } from 'node:process'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { inspectJetBrainsReference } from './jetbrains-reference'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse())
    await dispose()
})

const usageLine = 'export const value = "\u{1F69C}" + localAlias()'
const sourceCode = `import { finalAction as localAlias } from "./barrel"\r\n${usageLine}\r\n`
const targetCode = 'export function finalAction() { return "private saved body" }\r\n'
const character = usageLine.indexOf('localAlias')

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

async function fixture() {
  const temp = await realpath(tmpdir())
  const project = await realpath(await mkdtemp(join(temp, 'airi-reference-')))
  cleanup.push(async () => {
    const name = relative(temp, await realpath(project))
    if (!name.startsWith('airi-reference-') || name.includes(sep))
      throw new Error('Unexpected test directory.')
    await rm(project, { recursive: true, force: true })
  })
  await mkdir(join(project, 'src'))
  const source = join(project, 'src', 'usage.ts')
  await writeFile(source, sourceCode)
  await writeFile(join(project, 'src', 'def.ts'), targetCode)
  await writeFile(join(project, 'src', 'barrel.ts'), 'export { finalAction } from "./next"\n')
  await writeFile(join(project, 'src', 'next.ts'), 'export { finalAction } from "./def"\n')
  await writeFile(join(project, 'ungranted.ts'), targetCode)

  const profile = {
    name: 'get_symbol_info',
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['filePath', 'line', 'column'],
      properties: { filePath: { type: 'string' }, line: { type: 'integer' }, column: { type: 'integer' } },
    },
  }
  const state = {
    serverName: 'WebStorm MCP Server',
    redirect: false,
    requests: [] as string[],
    headers: new Set<string | undefined>(),
    profile,
    result: {
      documentation: 'private IDE prose',
      symbolInfo: {
        name: 'finalAction',
        declarationFile: 'src\\def.ts',
        declarationLine: 1,
        declarationText: 'private declaration',
      },
      partialResultReason: null,
    } as unknown,
    call: vi.fn(async (_params: unknown): Promise<unknown> => ({
      content: [{ type: 'text', text: 'private tool text' }],
      structuredContent: state.result,
    })),
  }

  const server = createServer(async (req, res) => {
    state.requests.push(`${req.method} ${req.url}`)
    state.headers.add(req.headersDistinct.ij_mcp_server_project_path?.[0])
    if (state.redirect)
      return res.writeHead(307, { location: '/not-the-endpoint' }).end()
    if (req.method !== 'POST')
      return res.writeHead(req.method === 'DELETE' ? 204 : 405).end()

    let body = ''
    for await (const chunk of req)
      body += chunk
    const request = JSON.parse(body) as { id?: number, method: string, params?: Record<string, unknown> }
    if (request.id == null)
      return res.writeHead(202).end()

    let result: unknown
    if (request.method === 'initialize') {
      result = { protocolVersion: request.params?.protocolVersion, serverInfo: { name: state.serverName, version: '1' }, capabilities: { tools: {} } }
    }
    else if (request.method === 'tools/list') {
      result = { tools: [state.profile, { name: 'unrelated', inputSchema: { type: 'object' } }] }
    }
    else {
      result = await state.call(request.params)
    }

    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'reference-test' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing test port.')

  return {
    binding: { project, scope: 'src', port: String(address.port) },
    input: { filePath: 'usage.ts', position: { line: 1, character }, revision: hash(sourceCode) },
    state,
    source,
  }
}

describe('local WebStorm reference inspection', () => {
  it('projects the IDE target name, not the alias at the saved UTF-16 position', async () => {
    const { binding, input, state } = await fixture()
    const result = await inspectJetBrainsReference(binding, input)
    expect(result).toEqual({
      provider: 'webstorm',
      status: 'resolved',
      indexRevision: 'unknown',
      source: {
        filePath: 'usage.ts',
        range: { start: { line: 1, character }, end: { line: 1, character: character + 10 } },
        revision: hash(sourceCode),
      },
      candidates: [{
        filePath: 'def.ts',
        range: { start: { line: 0, character: 16 }, end: { line: 0, character: 27 } },
        revision: hash(targetCode),
      }],
    })
    expect(state.call).toHaveBeenCalledExactlyOnceWith({ name: 'get_symbol_info', arguments: {
      filePath: 'src/usage.ts',
      line: 2,
      column: character + 1,
    } })
    expect(state.headers).toEqual(new Set([binding.project.replaceAll('\\', '/')]))
    expect(state.requests).toContain('DELETE /stream')
    expect(JSON.stringify(result)).not.toMatch(/private|src\\\\|unrelated/)
  })

  it('asks WebStorm once about the original name in a proved import alias', async () => {
    const { binding, input, state } = await fixture()
    state.call.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        symbolInfo: { name: 'localAlias', declarationFile: 'src/usage.ts', declarationLine: 1 },
        partialResultReason: 'private index detail',
      },
    })
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({
      status: 'partial',
      reason: 'index_partial',
      candidates: [{ filePath: 'def.ts', revision: hash(targetCode) }],
    })
    expect(state.call).toHaveBeenCalledTimes(2)
    expect(state.call).toHaveBeenNthCalledWith(2, {
      name: 'get_symbol_info',
      arguments: { filePath: 'src/usage.ts', line: 1, column: 10 },
    })
  })

  it('does not follow an alias that does not match the saved named binding', async () => {
    const { binding, input, state } = await fixture()
    state.result = { symbolInfo: { name: 'otherAlias', declarationFile: 'src/usage.ts', declarationLine: 1 } }
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'partial', candidates: [] })
    expect(state.call).toHaveBeenCalledTimes(1)
  })

  it('does not request the imported name after the saved source changes', async () => {
    const { binding, input, state, source } = await fixture()
    state.call.mockImplementationOnce(async () => {
      await writeFile(source, `${sourceCode}// saved during the first lookup`)
      return {
        content: [],
        structuredContent: { symbolInfo: { name: 'localAlias', declarationFile: 'src/usage.ts', declarationLine: 1 } },
      }
    })
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'stale', candidates: [] })
    expect(state.call).toHaveBeenCalledTimes(1)
  })

  it('stops instead of following an alias that points back to itself', async () => {
    const { binding, input, state } = await fixture()
    state.result = { symbolInfo: { name: 'localAlias', declarationFile: 'src/usage.ts', declarationLine: 1 } }
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'partial', candidates: [] })
    expect(state.call).toHaveBeenCalledTimes(2)
  })

  it('keeps a partial scoped candidate without repeating the IDE warning', async () => {
    const { binding, input, state } = await fixture()
    state.result = {
      partialResultReason: 'private IDE warning',
      symbolInfo: { name: 'finalAction', declarationFile: 'src/def.ts', declarationLine: 1 },
    }
    const result = await inspectJetBrainsReference(binding, input)
    expect(result).toMatchObject({ status: 'partial', reason: 'index_partial', candidates: [{ filePath: 'def.ts' }] })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it.each(['ungranted.ts', 'src/barrel.ts', 'src/def.ts:1'])('does not infer the target from %s', async (filePath) => {
    const { binding, input, state } = await fixture()
    state.result = { symbolInfo: { name: 'finalAction', declarationFile: filePath, declarationLine: 1 } }
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({
      status: 'partial',
      reason: 'no_bounded_candidate',
      candidates: [],
    })
  })

  it('rejects old bytes and extra arguments before contacting the IDE', async () => {
    const { binding, input, state } = await fixture()
    expect(await inspectJetBrainsReference(binding, { ...input, revision: '0'.repeat(64) })).toMatchObject({ status: 'stale', candidates: [] })
    expect(await inspectJetBrainsReference(binding, { ...input, project: 'ungranted' })).toMatchObject({ status: 'unavailable', candidates: [] })
    expect(state.requests).toEqual([])
  })

  it('rechecks a saved source when the IDE reports no target', async () => {
    const { binding, input, state, source } = await fixture()
    state.call.mockImplementationOnce(async () => {
      await writeFile(source, `${sourceCode}// saved a change`)
      return { content: [], structuredContent: { symbolInfo: null } }
    })
    expect(await inspectJetBrainsReference(binding, input)).toEqual({
      provider: 'webstorm',
      status: 'stale',
      reason: 'source_changed',
      indexRevision: 'unknown',
      candidates: [],
    })
  })

  it('rejects a capability with write access or an unexpected required argument', async () => {
    const { binding, input, state } = await fixture()
    state.profile.annotations.destructiveHint = true
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'unavailable', candidates: [] })
    state.profile.annotations.destructiveHint = false
    state.profile.inputSchema.required.push('unexpected')
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'unavailable', candidates: [] })
    expect(state.call).not.toHaveBeenCalled()
  })

  it('does not follow redirects from the configured IDE address', async () => {
    const { binding, input, state } = await fixture()
    state.redirect = true
    expect(await inspectJetBrainsReference(binding, input)).toMatchObject({ status: 'unavailable', candidates: [] })
    expect(state.requests).toEqual(['POST /stream'])
  })

  it('runs the local command without starting an MCP server or publishing raw diagnostics', async () => {
    const { binding, input, state } = await fixture()
    const { stdout } = await promisify(execFile)(execPath, [
      '--import',
      'tsx',
      'scripts/inspect-ide-reference.ts',
      '--project',
      binding.project,
      '--scope',
      binding.scope,
      '--port',
      binding.port,
      '--file',
      input.filePath,
      '--line',
      String(input.position.line),
      '--character',
      String(input.position.character),
      '--revision',
      input.revision,
    ], { timeout: 15_000 })
    expect(JSON.parse(stdout)).toMatchObject({ navigation: { status: 'resolved', candidates: [{ filePath: 'def.ts' }] } })
    expect(stdout).not.toMatch(/private|unrelated|jsonrpc/)
    expect(state.call).toHaveBeenCalledTimes(1)
  }, 15_000)
})

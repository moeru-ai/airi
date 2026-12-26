import process, { argv, stdin } from 'node:process'

import { parseArgs } from 'node:util'

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { createWebStormServer } from '../server/webstorm'

/**
 * This entry point never starts the desktop or Terminal runtimes.
 *
 * Call stack:
 *
 * main
 *   -> {@link createWebStormServer}
 *     -> coding_search_symbol
 *       -> WebStorm search_symbol
 *     -> coding_resolve_reference
 *       -> WebStorm get_symbol_info
 */
async function main() {
  const { values, tokens } = parseArgs({
    args: argv.slice(2),
    tokens: true,
    options: {
      'webstorm-project': { type: 'string' },
      'webstorm-scope': { type: 'string' },
      'webstorm-port': { type: 'string' },
    },
  })
  const { 'webstorm-project': project, 'webstorm-scope': scope, 'webstorm-port': port } = values
  if (tokens.length !== 3 || !project || !scope || !port)
    throw new Error('Specify one project, scope and port.')

  const server = await createWebStormServer({ project, scope, port })
  await server.connect(new StdioServerTransport())
  // Closing the server also cancels all active lookups.
  stdin.once('end', () => void server.close())
}

void main().catch(() => {
  console.error('Cannot start WebStorm search. Check --webstorm-project, --webstorm-scope and --webstorm-port.')
  process.exitCode = 1
})

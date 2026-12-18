import { argv, exit, stderr, stdout } from 'node:process'
import { parseArgs } from 'node:util'

import { inspectJetBrainsReference } from '../src/main/services/airi/mcp-servers/jetbrains-reference'

/**
 * Gives the local operator one saved-reference lookup.
 *
 * Call stack:
 *
 * main
 *   -> inspectJetBrainsReference
 *     -> McpClient -> WebStorm get_symbol_info
 */
async function main() {
  const { values, tokens } = parseArgs({
    args: argv.slice(2),
    tokens: true,
    options: {
      project: { type: 'string' },
      scope: { type: 'string' },
      port: { type: 'string' },
      file: { type: 'string' },
      line: { type: 'string' },
      character: { type: 'string' },
      revision: { type: 'string' },
    },
  })

  if (Object.values(values).length !== 7 || tokens.length !== 7
    || !values.project || !values.scope || !values.port || !values.file || !values.revision
    || !/^(?:0|[1-9]\d*)$/.test(values.line ?? '') || !/^(?:0|[1-9]\d*)$/.test(values.character ?? '')) {
    throw new Error('Invalid reference probe options.')
  }

  const navigation = await inspectJetBrainsReference({
    project: values.project,
    scope: values.scope,
    port: values.port,
  }, {
    filePath: values.file,
    position: { line: Number(values.line), character: Number(values.character) },
    revision: values.revision,
  })
  stdout.write(`${JSON.stringify({ navigation })}\n`)
}

main().catch(() => {
  stderr.write('Provide --project, --scope, --port, --file, --line, --character, and --revision.\n')
  exit(2)
})

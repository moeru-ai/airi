import process from 'node:process'

import { parseArgs } from 'node:util'

import { inspectSavedTypeScriptReference } from '../src/main/services/airi/mcp-servers/typescript-reference'

/**
 * Runs one local TypeScript lookup. It does not start an IDE or register a tool.
 *
 * Call stack:
 *
 * main
 *   -> inspectSavedTypeScriptReference
 *     -> TypeScript language service on the saved snapshot
 */
async function main() {
  const { values, tokens } = parseArgs({
    args: process.argv.slice(2),
    tokens: true,
    options: {
      project: { type: 'string' },
      scope: { type: 'string' },
      file: { type: 'string' },
      line: { type: 'string' },
      character: { type: 'string' },
      revision: { type: 'string' },
      include: { type: 'string', multiple: true },
      alias: { type: 'string', multiple: true },
    },
  })

  const required = tokens.filter(token => token.kind === 'option' && token.name !== 'alias' && token.name !== 'include')
  if (required.length !== 6
    || !values.project || !values.scope || !values.file || !values.revision
    || !/^(?:0|[1-9]\d*)$/.test(values.line ?? '') || !/^(?:0|[1-9]\d*)$/.test(values.character ?? '')) {
    throw new Error('Invalid saved reference options.')
  }

  const navigation = await inspectSavedTypeScriptReference({
    project: values.project,
    scope: values.scope,
    files: values.include ?? [],
    aliases: values.alias,
  }, {
    filePath: values.file,
    position: { line: Number(values.line), character: Number(values.character) },
    revision: values.revision,
  })
  process.stdout.write(`${JSON.stringify({ navigation })}\n`)
}

main().catch(() => {
  process.stderr.write('Provide --project, --scope, --file, --line, --character, and --revision.\n')
  process.exitCode = 2
})

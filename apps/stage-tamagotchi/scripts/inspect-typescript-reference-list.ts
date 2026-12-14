import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import { prepareTypeScriptReferenceList } from '../src/main/services/airi/mcp-servers/typescript-reference-list'

/**
 * Previews a source list and lets the local terminal operator confirm one lookup.
 *
 * Call stack:
 *
 * main -> prepareTypeScriptReferenceList -> lookup -> inspectSavedTypeScriptReference
 */
async function main() {
  const mode = process.argv[2]
  const { values, tokens } = parseArgs({
    args: process.argv.slice(3),
    tokens: true,
    options: {
      project: { type: 'string' },
      scope: { type: 'string' },
      manifest: { type: 'string' },
      file: { type: 'string' },
      line: { type: 'string' },
      character: { type: 'string' },
      revision: { type: 'string' },
    },
  })
  if (!values.project || !values.scope || !values.manifest)
    throw new Error('Missing project, scope, or manifest.')
  const binding = { project: values.project, scope: values.scope, manifest: values.manifest }
  if (mode === 'preview' && tokens.length === 3) {
    const { preview } = await prepareTypeScriptReferenceList(binding)
    process.stdout.write(JSON.stringify({ preview }) + '\n')
    return
  }

  if (mode !== 'lookup' || tokens.length !== 7 || !values.file || !values.revision
    || !/^(?:0|[1-9]\d*)$/.test(values.line ?? '') || !/^(?:0|[1-9]\d*)$/.test(values.character ?? '')) {
    throw new Error('Invalid lookup options.')
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('Lookup requires a local terminal. Use preview to inspect the list without approval.\n')
    process.exitCode = 2
    return
  }

  const plan = await prepareTypeScriptReferenceList(binding)
  if (!plan.preview.files.includes(values.file))
    throw new Error('The reference file is not in the list.')
  process.stdout.write(JSON.stringify({ preview: plan.preview }, null, 2) + '\n')
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const confirmation = await input.question('Type ' + plan.challenge + ' to use this list once: ')
    const result = await plan.lookup(confirmation, {
      filePath: values.file,
      position: { line: Number(values.line), character: Number(values.character) },
      revision: values.revision,
    })
    process.stdout.write(JSON.stringify(result) + '\n')
    if (!('navigation' in result))
      process.exitCode = 2
  }
  finally {
    input.close()
  }
}

main().catch(() => {
  process.stderr.write('Use preview or lookup with a local project, scope, and valid source list.\n')
  process.exitCode = 2
})

#!/usr/bin/env node

import process from 'node:process'

import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import { prepareSession } from '../session'

function position(text: string | undefined) {
  return text && /^(?:0|[1-9]\d*)$/.test(text) ? Number(text) : undefined
}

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
      diagnostics: { type: 'string' },
      scratch: { type: 'string' },
    },
  })
  if (!values.project || !values.scope || !values.manifest)
    throw new Error('Missing project, scope, or manifest.')

  const options = { project: values.project, scope: values.scope, manifest: values.manifest }
  if (mode === 'preview' && tokens.length === 3) {
    const { preview } = await prepareSession(options)
    process.stdout.write(`${JSON.stringify({ preview })}\n`)
    return
  }

  const line = position(values.line)
  const character = position(values.character)
  const wantsDiagnostics = values.diagnostics === 'offline' && Boolean(values.scratch)
  if (mode !== 'lookup' || tokens.length !== (wantsDiagnostics ? 9 : 7) || !values.file || !values.revision
    || line === undefined || character === undefined || (!wantsDiagnostics && (values.diagnostics || values.scratch))) {
    throw new Error('Invalid lookup options.')
  }

  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    process.stderr.write('Lookup requires a local terminal. Preview does not authorize a lookup.\n')
    process.exitCode = 2
    return
  }

  const session = await prepareSession({ ...options, offlineScratch: wantsDiagnostics ? values.scratch : undefined })
  if (!session.preview.files.includes(values.file))
    throw new Error('Include the reference file in the list.')

  process.stderr.write(`${JSON.stringify({ preview: session.preview }, null, 2)}\n`)
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await terminal.question(`Type ${session.challenge} to use this list once: `)
    const result = await session.lookup(answer, {
      filePath: values.file,
      position: { line, character },
      revision: values.revision,
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (!('navigation' in result))
      process.exitCode = 2
  }
  finally {
    terminal.close()
  }
}

main().catch(() => {
  process.stderr.write('Use preview or lookup with a local project, scope, and valid source list.\n')
  process.exitCode = 2
})

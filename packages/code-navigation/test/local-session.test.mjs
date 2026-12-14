import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, isAbsolute, join } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- These checks use the installed Node runtime without a test loader.
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// eslint-disable-next-line antfu/no-import-dist, no-restricted-syntax -- This test checks the built artifact that the local package ships.
import { prepareSession } from '../dist/session.mjs'

const use = 'import { exported as local } from "@scope/public"\nexport const value = local()'
const target = 'export function calculate() { return 7 }\n'
const table = JSON.stringify({
  files: ['aliases.ts', 'origin.ts', 'use.ts'],
  aliases: ['@scope/public=aliases.ts'],
})
const sha = text => createHash('sha256').update(text).digest('hex')
const input = { filePath: 'use.ts', position: { line: 1, character: 21 }, revision: sha(use) }

async function project(root, name, source = use) {
  const base = join(root, name)
  const directory = join(base, 'src')
  await mkdir(directory, { recursive: true })
  await Promise.all([
    writeFile(join(directory, 'source-list.json'), table),
    writeFile(join(directory, 'aliases.ts'), 'export { calculate as exported } from "./origin"\n'),
    writeFile(join(directory, 'origin.ts'), target),
    writeFile(join(directory, 'use.ts'), source),
    writeFile(join(directory, 'unlisted.ts'), 'export const notAuthorized = 0\n'),
  ])
  return { directory, options: { project: base, scope: 'src', manifest: 'source-list.json' } }
}

const storage = process.env.AIRI_CODE_TEST_SCRATCH || fileURLToPath(new URL('.', import.meta.url))
test('standalone saved reference checks', async (suite) => {
  assert(storage && isAbsolute(storage), 'Choose existing absolute AIRI_CODE_TEST_SCRATCH.')
  const parent = await realpath(storage)
  const scratch = await realpath(await mkdtemp(join(parent, 'airi-code-check-')))
  suite.after(async () => {
    assert.equal(await realpath(scratch), scratch)
    assert.equal(dirname(scratch), parent)
    assert(basename(scratch).startsWith('airi-code-check-'))
    await rm(scratch, { recursive: true })
  })

  await suite.test('package has a local bin and cannot be published by default', async () => {
    const { readFile } = await import('node:fs/promises')
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(manifest.private, true)
    assert.equal(manifest.bin['airi-code'], './dist/bin/run.mjs')
    assert.deepEqual(manifest.files, ['LICENSE', 'README.md', 'dist'])
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['typescript', 'valibot'])
  })

  await suite.test('preview opens only the list, not its sources', async (context) => {
    const { options, directory } = await project(scratch, 'preview')
    const opens = context.mock.method(fs.promises, 'open')
    const directoryReads = context.mock.method(fs.promises, 'readdir')
    syncBuiltinESMExports()
    try {
      const plan = await prepareSession(options)
      assert.deepEqual(plan.preview.files, ['aliases.ts', 'origin.ts', 'use.ts'])
      assert.deepEqual(opens.mock.calls.map(call => call.arguments[0]), [join(directory, 'source-list.json')])
      assert.equal(directoryReads.mock.calls.length, 0)
      assert.deepEqual(await plan.lookup(sha(table), input), { status: 'not_approved' })
      assert.equal(opens.mock.calls.length, 1)
    }
    finally {
      context.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })

  await suite.test('confirmation is single-use and cannot extend the list', async () => {
    const { options } = await project(scratch, 'complete')
    const plan = await prepareSession(options)
    const result = await plan.lookup(plan.challenge, input)
    assert.equal(result.navigation?.status, 'resolved')
    assert.equal(result.navigation.source.revision, input.revision)
    assert.deepEqual(result.navigation.candidates.map(item => [item.filePath, item.revision]), [['origin.ts', sha(target)]])
    assert.deepEqual(Object.keys(result), ['navigation'])
    assert.deepEqual(await plan.lookup(plan.challenge, input), { status: 'not_approved' })
    const next = await prepareSession(options)
    assert.deepEqual(await next.lookup(next.challenge, { ...input, filePath: 'unlisted.ts' }), { status: 'not_approved' })
  })

  await suite.test('an unlisted original stays partial and an old SHA stays stale', async () => {
    const { options, directory } = await project(scratch, 'partial')
    await writeFile(join(directory, 'source-list.json'), JSON.stringify({
      files: ['aliases.ts', 'use.ts'],
      aliases: ['@scope/public=aliases.ts'],
    }))
    const first = await prepareSession(options)
    const partial = await first.lookup(first.challenge, input)
    assert.equal(partial.navigation?.status, 'partial')
    assert.deepEqual(partial.navigation.candidates, [])
    const second = await prepareSession(options)
    const stale = await second.lookup(second.challenge, { ...input, revision: '0'.repeat(64) })
    assert.equal(stale.navigation?.status, 'stale')
    assert.deepEqual(stale.navigation.candidates, [])
  })

  await suite.test('unlisted triple-slash paths keep a known definition partial', async (context) => {
    const source = '/// <reference path="./unlisted" />\nconst known = 1\nknown'
    const { options, directory } = await project(scratch, 'triple-slash', source)
    const path = join(directory, 'unlisted.d.ts')
    const manifest = join(directory, 'source-list.json')
    await writeFile(path, 'declare const extra: string\n')
    await writeFile(manifest, JSON.stringify({ files: ['use.ts'] }))
    const query = { filePath: 'use.ts', position: { line: 2, character: 1 }, revision: sha(source) }
    const open = context.mock.method(fs.promises, 'open')
    syncBuiltinESMExports()
    try {
      const plan = await prepareSession(options)
      const result = await plan.lookup(plan.challenge, query)
      assert.equal(result.navigation.status, 'partial')
      assert.deepEqual(result.navigation.candidates.map(item => item.filePath), ['use.ts'])
      assert(!open.mock.calls.some(call => call.arguments[0] === path))
    }
    finally {
      context.mock.restoreAll()
      syncBuiltinESMExports()
    }

    await writeFile(manifest, JSON.stringify({ files: ['unlisted.d.ts', 'use.ts'] }))
    const approved = await prepareSession(options)
    const result = await approved.lookup(approved.challenge, query)
    assert.equal(result.navigation.status, 'resolved')
    assert.deepEqual(result.navigation.candidates.map(item => item.filePath), ['use.ts'])
  })

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4959499308
  // ROOT CAUSE:
  // The completeness check omitted .js and .jsx. Include both extensions in the first group that TypeScript uses with allowJs.
  await suite.test('extensionless path references follow the JavaScript extension group (PR #3813)', async () => {
    const source = '/// <reference path="./extra" />\nconst known = 1\nknown'
    const query = { filePath: 'use.js', position: { line: 2, character: 1 }, revision: sha(source) }
    for (const [extension, status] of [['js', 'resolved'], ['jsx', 'resolved'], ['mjs', 'partial'], ['cjs', 'partial']]) {
      const { options, directory } = await project(scratch, `path-${extension}`)
      const extra = `extra.${extension}`
      await writeFile(join(directory, 'use.js'), source)
      await writeFile(join(directory, extra), 'const other = 2\n')
      await writeFile(join(directory, 'source-list.json'), JSON.stringify({ files: [extra, 'use.js'] }))
      const plan = await prepareSession(options)
      const result = await plan.lookup(plan.challenge, query)
      assert.equal(result.navigation.status, status, extra)
      assert.deepEqual(result.navigation.candidates.map(item => item.filePath), ['use.js'])
    }
  })

  await suite.test('import specifiers preserve the file-start definition point', async () => {
    for (const [name, source] of [
      ['static', 'import { calculate } from "./origin"'],
      ['dynamic', 'const module = import("./origin")'],
    ]) {
      const { options } = await project(scratch, name, source)
      const plan = await prepareSession(options)
      const result = await plan.lookup(plan.challenge, {
        filePath: 'use.ts',
        position: { line: 0, character: source.indexOf('origin') },
        revision: sha(source),
      })
      const start = { line: 0, character: 0 }
      assert.equal(result.navigation.status, 'resolved')
      assert.deepEqual(result.navigation.candidates, [{
        filePath: 'origin.ts',
        revision: sha(target),
        range: { start, end: start },
      }])
    }
  })

  await suite.test('triple-slash type references respect the approved virtual files', async (context) => {
    const source = '/// <reference types="./overloads" />\nconst known = 1\nknown'
    const { options, directory } = await project(scratch, 'type-reference', source)
    const path = join(directory, 'overloads.d.ts')
    const manifest = join(directory, 'source-list.json')
    await writeFile(path, 'declare const extra: string\n')
    await writeFile(manifest, JSON.stringify({ files: ['use.ts'] }))
    const query = { filePath: 'use.ts', position: { line: 2, character: 1 }, revision: sha(source) }
    const open = context.mock.method(fs.promises, 'open')
    syncBuiltinESMExports()
    try {
      const plan = await prepareSession(options)
      const result = await plan.lookup(plan.challenge, query)
      assert.equal(result.navigation.status, 'partial')
      assert.deepEqual(result.navigation.candidates.map(item => item.filePath), ['use.ts'])
      assert(!open.mock.calls.some(call => call.arguments[0] === path))
    }
    finally {
      context.mock.restoreAll()
      syncBuiltinESMExports()
    }

    await writeFile(manifest, JSON.stringify({ files: ['overloads.d.ts', 'use.ts'] }))
    const approved = await prepareSession(options)
    assert.equal((await approved.lookup(approved.challenge, query)).navigation.status, 'resolved')
  })

  await suite.test('a namespace reference jumps to its import only when the alias resolves', async () => {
    const source = 'import * as ns from "./origin"\nns.calculate()'
    const { options, directory } = await project(scratch, 'namespace', source)
    const query = { filePath: 'use.ts', position: { line: 1, character: 0 }, revision: sha(source) }
    const plan = await prepareSession(options)
    const result = await plan.lookup(plan.challenge, query)
    assert.equal(result.navigation.status, 'resolved')
    assert.deepEqual(result.navigation.candidates, [{
      filePath: 'use.ts',
      revision: query.revision,
      range: { start: { line: 0, character: 12 }, end: { line: 0, character: 14 } },
    }])

    await writeFile(join(directory, 'source-list.json'), JSON.stringify({ files: ['use.ts'] }))
    const limited = await prepareSession(options)
    const missing = await limited.lookup(limited.challenge, query)
    assert.equal(missing.navigation.status, 'partial')
    assert.deepEqual(missing.navigation.candidates, [])
  })

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4915887750
  // ROOT CAUSE:
  // The former scan only visited ES imports. The token tree also contains JSDoc imports.
  await suite.test('JSDoc namespace navigation uses only approved modules (PR #3813)', async () => {
    const source = '/** @import * as ns from "./origin" */\n/** @type {ns.Foo} */\nconst value = { count: 1 }\n'
    const { directory, options } = await project(scratch, 'jsdoc-namespace')
    const manifest = join(directory, 'source-list.json')
    await writeFile(join(directory, 'use.js'), source)
    await writeFile(join(directory, 'origin.ts'), 'export interface Foo { count: number }\n')
    await writeFile(manifest, JSON.stringify({ files: ['origin.ts', 'use.js'] }))
    const query = { filePath: 'use.js', position: { line: 1, character: 12 }, revision: sha(source) }
    const plan = await prepareSession(options)
    const result = await plan.lookup(plan.challenge, query)
    const start = source.indexOf('ns from')
    assert.equal(result.navigation.status, 'resolved')
    assert.deepEqual(result.navigation.candidates, [{
      filePath: 'use.js',
      revision: query.revision,
      range: { start: { line: 0, character: start }, end: { line: 0, character: start + 2 } },
    }])

    await writeFile(manifest, JSON.stringify({ files: ['use.js'] }))
    const limited = await prepareSession(options)
    const missing = await limited.lookup(limited.challenge, query)
    assert.equal(missing.navigation.status, 'partial')
    assert.deepEqual(missing.navigation.candidates, [])
  })

  await suite.test('changed list or listed source invalidates the approval', async () => {
    for (const path of ['source-list.json', 'origin.ts']) {
      const { options, directory } = await project(scratch, path)
      const plan = await prepareSession(options)
      await writeFile(join(directory, path), path === 'source-list.json' ? `${table}\n` : `${target}\n`)
      assert.deepEqual(await plan.lookup(plan.challenge, input), { status: 'authorization_invalidated' })
    }
  })

  await suite.test('a change after source reads suppresses the result', async (context) => {
    const { options, directory } = await project(scratch, 'late-change')
    const plan = await prepareSession(options)
    const open = fs.promises.open
    let seenSource = false
    let changed = false
    context.mock.method(fs.promises, 'open', async (path, ...args) => {
      if (path === join(directory, 'use.ts'))
        seenSource = true
      if (seenSource && !changed && path === join(directory, 'source-list.json')) {
        changed = true
        await writeFile(join(directory, 'origin.ts'), `${target}\n`)
      }
      return open(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      assert.deepEqual(await plan.lookup(plan.challenge, input), { status: 'authorization_invalidated' })
      assert.equal(changed, true)
    }
    finally {
      context.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })

  await suite.test('UTF-16 coordinates exclude a BOM while the revision includes it', async () => {
    const decoded = 'const flag = "🌱"; flag'
    const saved = `\uFEFF${decoded}`
    const { options } = await project(scratch, 'bom', saved)
    const plan = await prepareSession(options)
    const reference = decoded.lastIndexOf('flag')
    const result = await plan.lookup(plan.challenge, {
      filePath: 'use.ts',
      position: { line: 0, character: reference },
      revision: sha(saved),
    })
    assert.equal(result.navigation.status, 'resolved')
    assert.equal(result.navigation.source.revision, sha(saved))
    assert.deepEqual(result.navigation.source.range.start, { line: 0, character: reference })
    assert.deepEqual(result.navigation.candidates[0].range.start, { line: 0, character: 'const '.length })
    assert.equal(result.navigation.candidates[0].revision, sha(saved))
  })
})

import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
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
    assert.equal(result.diagnostics.status, 'not_computed')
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

  await suite.test('the fixed alint rule shares the approved saved revision', { skip: process.platform === 'win32' }, async () => {
    const checkRoot = join(scratch, 'private-checks')
    await mkdir(checkRoot, { mode: 0o700 })
    const publicRoot = join(scratch, 'shared-checks')
    await mkdir(publicRoot)
    await chmod(publicRoot, 0o750)
    const shared = await project(scratch, 'shared-parent')
    const refused = await prepareSession({ ...shared.options, offlineScratch: publicRoot })
    const result = await refused.lookup(refused.challenge, input)
    assert.equal(result.diagnostics.reason, 'private_copy_unavailable')
    assert.deepEqual(await readdir(publicRoot), [])
    for (const source of [use, `${use}\n`]) {
      const { options } = await project(scratch, source === use ? 'missing-newline' : 'with-newline', source)
      const plan = await prepareSession({ ...options, offlineScratch: checkRoot })
      const result = await plan.lookup(plan.challenge, { ...input, revision: sha(source) })
      assert.equal(result.navigation?.status, 'resolved')
      assert.equal(result.diagnostics.status, source === use ? 'findings' : 'no_finding')
      assert.equal(result.diagnostics.revision, result.navigation.source.revision)
      assert.equal(result.diagnostics.coverage, 'saved/final-newline')
      assert.equal(result.diagnostics.tokens, 0)
      assert.equal(result.diagnostics.findings.length, Number(source === use))
      assert.deepEqual(await readdir(checkRoot), [])
    }

    const decoded = 'const flag = 1; flag'
    const withBOM = `\uFEFF${decoded}`
    const bomFixture = await project(scratch, 'bom', withBOM)
    const bom = await prepareSession({ ...bomFixture.options, offlineScratch: checkRoot })
    const bomResult = await bom.lookup(bom.challenge, {
      filePath: 'use.ts',
      position: { line: 0, character: decoded.lastIndexOf('flag') },
      revision: sha(withBOM),
    })
    assert.equal(bomResult.navigation.status, 'resolved')
    assert.equal(bomResult.diagnostics.status, 'findings')
    assert.equal(bomResult.diagnostics.revision, bomResult.navigation.source.revision)
    assert.deepEqual(bomResult.diagnostics.findings[0].range, {
      start: { line: 0, character: decoded.length },
      end: { line: 0, character: decoded.length },
    })
  })
})

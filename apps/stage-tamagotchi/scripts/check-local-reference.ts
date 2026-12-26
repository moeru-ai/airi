import type { TestContext } from 'node:test'

import assert from 'node:assert/strict'
import fs from 'node:fs'
import process from 'node:process'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { errorMessageFrom } from '@moeru/std'

import { inspectSavedTypeScriptReference } from '../src/main/services/airi/mcp-servers/typescript-reference'
import { prepareTypeScriptReferenceList } from '../src/main/services/airi/mcp-servers/typescript-reference-list'

const manifestName = 'reference-list.json'
const sourceName = 'usage.ts'
const definitionName = 'lib/definition.ts'
const sourceText = [
  'import { build as call } from "@fixture/barrel"',
  'export const result = call(1)',
  'export function local() {',
  '  const call = (value: number) => value + 1',
  '  return call(1)',
  '}',
].join('\n')
const definitionText = 'export function build(value: number) { return value }\n'
const alias = '@fixture/*=lib/*'
const extraFiles = ['lib/barrel.ts', 'lib/decoy.ts', definitionName]
const listedFiles = [...extraFiles, sourceName].sort()
const manifestText = JSON.stringify({ files: listedFiles, aliases: [alias] })

function revision(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function request(filePath: string, text: string, line: number, name: string) {
  const character = text.split('\n')[line]?.indexOf(name) ?? -1
  assert(character >= 0, 'The fixture must contain the requested name.')
  return { filePath, position: { line, character }, revision: revision(text) }
}

const call = request(sourceName, sourceText, 1, 'call')

async function writeSources(scope: string) {
  await mkdir(join(scope, 'lib'), { recursive: true })
  await Promise.all([
    writeFile(join(scope, sourceName), sourceText),
    writeFile(join(scope, 'omitted.ts'), 'export const outsideList = true\n'),
    writeFile(join(scope, 'lib/barrel.ts'), 'export { build } from "./definition"\n'),
    writeFile(join(scope, 'lib/decoy.ts'), 'export function build(value: number) { return -value }\n'),
    writeFile(join(scope, definitionName), definitionText),
    writeFile(join(scope, manifestName), manifestText),
  ])
}

async function fixture(root: string) {
  const project = await realpath(await mkdtemp(join(root, 'fixture-')))
  const scope = join(project, 'src')
  await writeSources(scope)
  return {
    binding: { project, scope: 'src', files: extraFiles, aliases: [alias] },
    list: { project, scope: 'src', manifest: manifestName },
    scope,
    manifest: join(scope, manifestName),
  }
}

function openedPath(path: unknown) {
  if (path instanceof URL)
    return fileURLToPath(path)
  if (Buffer.isBuffer(path))
    return resolve(path.toString())
  return typeof path === 'string' ? resolve(path) : ''
}

async function observe<T>(context: TestContext, action: () => Promise<T>) {
  const readers = [
    context.mock.method(fs.promises, 'open'),
    context.mock.method(fs.promises, 'readFile'),
    context.mock.method(fs, 'open'),
    context.mock.method(fs, 'openSync'),
    context.mock.method(fs, 'readFile'),
    context.mock.method(fs, 'readFileSync'),
    context.mock.method(fs, 'createReadStream'),
  ]
  const enumerators = [
    context.mock.method(fs.promises, 'readdir'),
    context.mock.method(fs.promises, 'opendir'),
    context.mock.method(fs, 'readdir'),
    context.mock.method(fs, 'readdirSync'),
    context.mock.method(fs, 'opendir'),
    context.mock.method(fs, 'opendirSync'),
  ]
  syncBuiltinESMExports()
  try {
    const result = await action()
    for (const directory of enumerators)
      assert.equal(directory.mock.calls.length, 0, 'The check must not enumerate directories.')
    return { result, reads: readers.flatMap(reader => reader.mock.calls.map(entry => openedPath(entry.arguments[0]))) }
  }
  finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
}

function assertOnlyManifest(reads: string[], manifest: string) {
  assert(reads.every(path => path === manifest), 'No source file must be opened without confirmation.')
}

async function main() {
  const { values } = parseArgs({ options: { scratch: { type: 'string' } } })
  if (!values.scratch || !isAbsolute(values.scratch))
    throw new Error('Use --scratch with an existing absolute directory.')

  const scratch = await realpath(values.scratch)
  if (!/^[\x20-\x7E]+$/.test(scratch))
    throw new Error('Use a scratch directory with an ASCII path.')
  await test('local saved reference checks', async (suite) => {
    const root = await realpath(await mkdtemp(join(scratch, 'airi-reference-check-')))
    assert.equal(dirname(root), scratch)
    suite.after(async () => {
      assert.equal(await realpath(root), root)
      assert.equal(dirname(root), scratch)
      assert(basename(root).startsWith('airi-reference-check-'))
      await rm(root, { recursive: true })
    })

    await suite.test('resolves an explicit alias and respects a local shadow', async (context) => {
      const { binding } = await fixture(root)
      const { result } = await observe(context, () => inspectSavedTypeScriptReference(binding, call))
      assert.equal(result.status, 'resolved')
      assert.equal(result.source?.revision, call.revision)
      assert.deepEqual(result.candidates.map(candidate => [candidate.filePath, candidate.revision]), [[definitionName, revision(definitionText)]])

      const localCall = request(sourceName, sourceText, 4, 'call')
      const localDeclaration = request(sourceName, sourceText, 3, 'call')
      const shadow = await inspectSavedTypeScriptReference(binding, localCall)
      assert.equal(shadow.status, 'resolved')
      assert.deepEqual(shadow.candidates.map(candidate => [candidate.filePath, candidate.range.start]), [[sourceName, localDeclaration.position]])
    })

    await suite.test('keeps an unlisted definition partial and refuses an old source revision', async (context) => {
      const { binding, scope } = await fixture(root)
      const narrow = { ...binding, files: ['lib/barrel.ts', 'lib/decoy.ts'] }
      const { result, reads } = await observe(context, () => inspectSavedTypeScriptReference(narrow, call))
      assert.equal(result.status, 'partial')
      assert.deepEqual(result.candidates, [])
      assert(!reads.includes(join(scope, definitionName)))

      await writeFile(join(scope, sourceName), sourceText.replace('call(1)', 'call(2)'))
      const stale = await inspectSavedTypeScriptReference(binding, call)
      assert.equal(stale.status, 'stale')
      assert.deepEqual(stale.candidates, [])
    })

    await suite.test('returns both positions for an ambiguous declaration', async () => {
      const { binding, scope } = await fixture(root)
      const usage = 'declare const value: Joined\n'
      await writeFile(join(scope, 'type-usage.ts'), usage)
      await writeFile(join(scope, 'left.ts'), 'interface Joined { left: string }\n')
      await writeFile(join(scope, 'right.ts'), 'interface Joined { right: string }\n')
      const result = await inspectSavedTypeScriptReference({ ...binding, files: ['left.ts', 'right.ts'] }, request('type-usage.ts', usage, 0, 'Joined'))
      assert.equal(result.status, 'ambiguous')
      assert.deepEqual(result.candidates.map(candidate => candidate.filePath).sort(), ['left.ts', 'right.ts'])
    })

    await suite.test('previews only the manifest and does not accept its digest as confirmation', async (context) => {
      const { list, manifest } = await fixture(root)
      const { result: plan, reads } = await observe(context, () => prepareTypeScriptReferenceList(list))
      assert.deepEqual(plan.preview.files, listedFiles)
      assert.deepEqual(plan.preview.aliases, [alias])
      assert(reads.includes(manifest))
      assertOnlyManifest(reads, manifest)

      const denied = await observe(context, () => plan.lookup(revision(manifestText), call))
      assert.deepEqual(denied.result, { status: 'not_approved' })
      assert.deepEqual(denied.reads, [])
    })

    await suite.test('uses one local confirmation for exactly the listed files', async (context) => {
      const { list, scope, manifest } = await fixture(root)
      const plan = await prepareTypeScriptReferenceList(list)
      const approved = await observe(context, () => plan.lookup(plan.challenge, call))
      assert('navigation' in approved.result)
      assert.equal(approved.result.navigation?.status, 'resolved')
      assert.deepEqual(approved.result.navigation?.candidates.map(candidate => candidate.filePath), [definitionName])
      assert.deepEqual([...new Set(approved.reads)].sort(), [manifest, ...listedFiles.map(file => join(scope, file))].sort())

      const replay = await observe(context, () => plan.lookup(plan.challenge, call))
      assert.deepEqual(replay.result, { status: 'not_approved' })
      assert.deepEqual(replay.reads, [])

      const next = await prepareTypeScriptReferenceList(list)
      const unlisted = await observe(context, () => next.lookup(next.challenge, { ...call, filePath: 'omitted.ts' }))
      assert.deepEqual(unlisted.result, { status: 'not_approved' })
      assert.deepEqual(unlisted.reads, [])
    })

    await suite.test('invalidates a changed list or saved file before opening source', async (context) => {
      for (const change of ['list', 'source']) {
        const { list, scope, manifest } = await fixture(root)
        const plan = await prepareTypeScriptReferenceList(list)
        if (change === 'list')
          await writeFile(manifest, `${manifestText}\n`)
        else
          await writeFile(join(scope, definitionName), definitionText.replace('return value', 'return 1'))
        const denial = await observe(context, () => plan.lookup(plan.challenge, call))
        assert.deepEqual(denial.result, { status: 'authorization_invalidated' })
        assertOnlyManifest(denial.reads, manifest)
      }
    })

    await suite.test('invalidates a replaced scope with the same names and bytes', async (context) => {
      const { list, scope, manifest } = await fixture(root)
      const plan = await prepareTypeScriptReferenceList(list)
      const retired = join(list.project, 'previous-src')
      assert.equal(await realpath(scope), scope)
      assert.equal(dirname(scope), list.project)
      assert.equal(dirname(retired), list.project)
      assert.equal(dirname(list.project), root)
      await assert.rejects(lstat(retired), { code: 'ENOENT' })
      await rename(scope, retired)
      await writeSources(scope)
      const denial = await observe(context, () => plan.lookup(plan.challenge, call))
      assert.deepEqual(denial.result, { status: 'authorization_invalidated' })
      assertOnlyManifest(denial.reads, manifest)
    })
  })
}

main().catch((error: unknown) => {
  const message = errorMessageFrom(error) ?? 'Could not start the local checks.'
  process.stderr.write(`${message}\n`)
  process.exitCode = 2
})

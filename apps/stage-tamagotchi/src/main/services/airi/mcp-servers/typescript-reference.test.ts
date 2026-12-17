import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { inspectSavedTypeScriptReference } from './typescript-reference'

describe('saved TypeScript reference evidence', () => {
  let project: string
  beforeEach(async () => {
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'airi-saved-reference-'))
    project = directory
    await mkdir(join(project, 'src'))
    await writeFile(join(project, 'src', 'origin.ts'), 'export interface Foo { n: number }\nexport const value = 1')
    await writeFile(join(project, 'src', 'extra.d.ts'), 'declare const other: number')
    await writeFile(join(project, 'src', 'ambient.d.ts'), 'declare module "fixture-pkg" { export function f(): number; export interface Foo {} }')
    return () => rm(directory, { recursive: true })
  })

  async function lookup(source: string, line: number, character: number, files: string[]) {
    const filePath = 'use.js'
    await writeFile(join(project, 'src', filePath), source)
    return inspectSavedTypeScriptReference({ project, scope: 'src', files }, {
      filePath,
      position: { line, character },
      revision: createHash('sha256').update(source).digest('hex'),
    })
  }

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4912199747
  // ROOT CAUSE:
  // A file definition has zero width. The range check must accept that point.
  it('preserves a file point at the start of an imported module', async () => {
    const source = 'import("./origin")'
    const result = await lookup(source, 0, source.indexOf('origin'), ['origin.ts'])
    const point = { line: 0, character: 0 }
    expect(result.status).toBe('resolved')
    expect(result.candidates).toMatchObject([{ filePath: 'origin.ts', range: { start: point, end: point } }])
  })

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4915887750
  // ROOT CAUSE:
  // The alias filter discarded valid namespace imports. Check the binding and its listed module.
  it.each([
    ['import * as ns from "./origin"', 'ns.value'],
    ['import * as n\\u0073 from "./origin"', 'ns.value'],
    ['/** @import * as ns from "./origin" */', '/** @type {ns.Foo} */\nconst value = { n: 1 }'],
  ])('requires the listed module for %s', async (declaration, usage) => {
    const source = `${declaration}\n${usage}`
    const hit = await lookup(source, 1, usage.indexOf('ns'), ['origin.ts'])
    const start = declaration.indexOf('as ') + 3
    const end = declaration.indexOf(' from')
    expect(hit.status).toBe('resolved')
    expect(hit.candidates).toMatchObject([{
      filePath: 'use.js',
      range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
    }])
    const missing = await lookup(source, 1, usage.indexOf('ns'), [])
    expect(missing.status).toBe('partial')
    expect(missing.candidates).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4915008317
  // ROOT CAUSE:
  // TypeScript resolves these directives outside the import hook. Check each directive in the virtual program.
  it.each(['path', 'types'])('keeps a candidate partial for an unlisted %s directive', async (kind) => {
    const source = `/// <reference ${kind}="./extra" />\nconst known = 1\nknown`
    const limited = await lookup(source, 2, 0, [])
    expect(limited.status).toBe('partial')
    expect(limited.candidates).toMatchObject([{ filePath: 'use.js' }])
    const complete = await lookup(source, 2, 0, ['extra.d.ts'])
    expect(complete.status).toBe('resolved')
    expect(complete.candidates).toEqual(limited.candidates)
  })

  // https://github.com/moeru-ai/airi/pull/3813#discussion_r4960271011
  // ROOT CAUSE:
  //
  // File resolution misses ambient modules. Use the checker on the selected
  // saved files to retain verified definitions and namespace aliases.
  it.each([
    ['import { f } from "fixture-pkg"', 'f()', 'f', 'ambient.d.ts'],
    ['import * as ns from "fixture-pkg"', 'ns.f()', 'ns', 'use.js'],
    ['/** @import * as ns from "fixture-pkg" */', '/** @type {ns.Foo} */', 'ns', 'use.js'],
  ])('recognizes approved ambient modules in %s (Issue #3813)', async (declaration, usage, token, target) => {
    const source = `${declaration}\n${usage}`
    const present = await lookup(source, 1, usage.indexOf(token), ['ambient.d.ts'])
    expect(present.status).toBe('resolved')
    expect(present.candidates).toMatchObject([{ filePath: target }])

    // The same file exists on disk but is outside this lookup's snapshot.
    const omitted = await lookup(source, 1, usage.indexOf(token), [])
    expect(omitted.status).toBe('partial')
    expect(omitted.candidates).toEqual([])
  })

  it('uses TypeScript line positions after Unicode separators', async () => {
    const result = await lookup('const known = 1\u2028known\u2029known', 2, 0, [])
    expect(result.status).toBe('resolved')
    expect(result.source?.range.start).toEqual({ line: 2, character: 0 })
  })
})

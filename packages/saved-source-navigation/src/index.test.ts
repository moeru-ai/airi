import type { SourceItem } from './index'

import { createHash } from 'node:crypto'

import { expect, it } from 'vitest'

import { inVirtualRoot, resolveSaved } from './index'

function saved(path: string, text: string) {
  return { path, text, revision: createHash('sha256').update(text).digest('hex') }
}

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4959499308
// ROOT CAUSE:
// TypeScript checks the first extension group for a path without a suffix. With allowJs, that group includes JS and JSX.
it.each([
  ['js', 'resolved'],
  ['jsx', 'resolved'],
  ['cjs', 'partial'],
  ['mjs', 'partial'],
])('checks an extensionless path against the listed .%s file', (extension, status) => {
  const source = saved('use.js', '/// <reference path="./extra" />\nconst known = 1\nknown')
  const extra = saved(`extra.${extension}`, 'const other = 2')
  const position = { line: 2, character: 0 }
  const missing = resolveSaved([source], source, position, {})
  const listed = resolveSaved([extra, source], source, position, {})
  expect(missing.status).toBe('partial')
  expect(listed.status).toBe(status)
  expect(listed.candidates).toMatchObject([{ filePath: 'use.js' }])
  expect(listed.indexRevision).not.toBe(missing.indexRevision)
})

const ambient = saved('ambient.d.ts', 'declare module "local-pkg" {\n  export function target(): void\n}')

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4960271011
// ROOT CAUSE:
// File resolution does not find ambient declarations. Check the symbol from the approved program.
it('finds a named import in an approved ambient declaration', () => {
  const source = saved('use.ts', 'import { target } from "local-pkg"\ntarget()')
  const position = { line: 1, character: 0 }

  const listed = resolveSaved([ambient, source], source, position, {})
  expect(listed.status).toBe('resolved')
  expect(listed.candidates).toEqual([{
    filePath: ambient.path,
    revision: ambient.revision,
    range: { start: { line: 1, character: 18 }, end: { line: 1, character: 24 } },
  }])

  const omitted = resolveSaved([source], source, position, {})
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it.each([
  ['use.ts', 'import * as ns from "local-pkg"\nns.target()', 0, 12],
  ['use.js', '/** @import * as ns from "local-pkg" */\n/** @type {ns.Widget} */\nlet value', 11, 17],
])('returns the ambient namespace binding in %s only with its declaration', (path, text, character, start) => {
  const source = saved(path, text)
  const declarations = saved(ambient.path, 'declare module "local-pkg" { export function target(): void; export interface Widget { size: number } }')
  const position = { line: 1, character }
  const listed = resolveSaved([declarations, source], source, position, {})
  expect(listed.status).toBe('resolved')
  expect(listed.candidates).toEqual([{
    filePath: source.path,
    revision: source.revision,
    range: { start: { line: 0, character: start }, end: { line: 0, character: start + 2 } },
  }])

  const omitted = resolveSaved([source], source, position, {})
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it.each([
  ['a different name', 'declare module "other-pkg" { export function target(): void }'],
  ['an augmentation', 'export {}\ndeclare module "local-pkg" { export function target(): void }'],
  ['an untyped declaration', 'declare module "local-pkg";'],
])('keeps a namespace partial for %s', (_label, text) => {
  const source = saved('use.ts', 'import * as ns from "local-pkg"\nns.target()')
  const declaration = saved(ambient.path, text)
  const result = resolveSaved([declaration, source], source, { line: 1, character: 0 }, {})
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('uses the explicit alias only when the checker does not choose an ambient declaration', () => {
  const source = saved('use.ts', 'import * as ns from "local-pkg"\nns.target()')
  const position = { line: 1, character: 0 }
  const paths = { 'local-pkg': [inVirtualRoot('target.ts')] }

  const missing = resolveSaved([ambient, source], source, position, paths)
  expect(missing.status).toBe('partial')
  expect(missing.candidates).toEqual([])

  const target = saved('target.ts', 'export function target() {}')
  const matched = resolveSaved([target, source], source, position, paths)
  expect(matched.status).toBe('resolved')
  expect(matched.candidates).toMatchObject([{ filePath: source.path }])

  const conflicting = resolveSaved([ambient, target, source], source, position, paths)
  expect(conflicting.status).toBe('partial')
  expect(conflicting.candidates).toEqual([])
})

it('keeps a verified ambient candidate partial if another import is unknown', () => {
  const source = saved('use.ts', 'import { target } from "local-pkg"\nimport "not-listed"\ntarget()')
  const result = resolveSaved([ambient, source], source, { line: 2, character: 0 }, {})
  expect(result.status).toBe('partial')
  expect(result.candidates).toMatchObject([{ filePath: ambient.path }])
})

it('uses the selected ambient pattern for a bare specifier only', () => {
  const declaration = saved('ambient.d.ts', 'declare module "*" { export function target(): void }')
  const bare = saved('use.ts', 'import * as ns from "local-pkg/feature"\nns.target()')
  const relative = saved('use.ts', 'import * as ns from "./not-listed"\nns.target()')
  const position = { line: 1, character: 0 }

  const declared = resolveSaved([declaration, bare], bare, position, {})
  expect(declared.status).toBe('resolved')
  expect(declared.candidates).toMatchObject([{ filePath: bare.path }])

  const missing = resolveSaved([declaration, relative], relative, position, {})
  expect(missing.status).toBe('partial')
  expect(missing.candidates).toEqual([])

  const mapped = resolveSaved([declaration, bare], bare, position, { 'local-pkg/*': [inVirtualRoot('lib/*')] })
  expect(mapped.status).toBe('partial')
  expect(mapped.candidates).toEqual([])
})

it('keeps a namespace partial for an invalid ambient declaration in JavaScript', () => {
  const source = saved('use.ts', 'import * as ns from "local-pkg"\nns.target()')
  const invalid = saved('ambient.js', ambient.text)
  const result = resolveSaved([invalid, source], source, { line: 1, character: 0 }, {})
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

function lookupBarrel(specifier: string, from: string, listed: SourceItem[]) {
  const source = saved(from, `import { target } from ${JSON.stringify(specifier)}\ntarget()`)
  return resolveSaved([...listed, source], source, { line: 1, character: 0 }, {})
}

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4961075755
// ROOT CAUSE:
// The directory set stores bare keys. TypeScript probes slash-terminated keys for these imports.
it.each([
  ['./lib/', 'use.ts', 'lib/index.ts'],
  ['./', 'use.ts', 'index.ts'],
  ['../', 'lib/use.ts', 'index.ts'],
])('resolves the listed index for %s from %s', (specifier, from, path) => {
  const target = saved(path, 'export function target() {}')
  const result = lookupBarrel(specifier, from, [target])
  expect(result.status).toBe('resolved')
  expect(result.candidates).toEqual([{
    filePath: target.path,
    revision: target.revision,
    range: { start: { line: 0, character: 16 }, end: { line: 0, character: 22 } },
  }])
})

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4961075767
// ROOT CAUSE:
// The relative gate required a slash. Bundler also treats a single dot or two dots as relative.
it.each([
  ['.', 'lib/use.ts', 'lib/index.ts'],
  ['..', 'lib/use.ts', 'index.ts'],
])('resolves the listed index for dot specifier %s', (specifier, from, path) => {
  const target = saved(path, 'export function target() {}')
  const approved = lookupBarrel(specifier, from, [target])
  expect(approved.status).toBe('resolved')
  expect(approved.candidates).toMatchObject([{ filePath: target.path, revision: target.revision }])

  const omitted = lookupBarrel(specifier, from, [])
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it('preserves the file and directory distinction of a trailing slash', () => {
  const neighbor = saved('lib.ts', 'export function target() {}')
  const index = saved('lib/index.ts', 'export function target() {}')
  const fileResult = lookupBarrel('./lib', 'use.ts', [neighbor, index])
  expect(fileResult.status).toBe('resolved')
  expect(fileResult.candidates).toMatchObject([{ filePath: neighbor.path }])

  const indexResult = lookupBarrel('./lib/', 'use.ts', [neighbor, index])
  expect(indexResult.status).toBe('resolved')
  expect(indexResult.candidates).toMatchObject([{ filePath: index.path }])

  const omitted = lookupBarrel('./lib/', 'use.ts', [neighbor, saved('lib/sibling.ts', 'export {}')])
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it.each(['lib/', '/saved/lib/', '.\\lib\\', './Lib/', './lib///'])('does not widen resolution for %s', (specifier) => {
  const result = lookupBarrel(specifier, 'use.ts', [saved('lib/index.ts', 'export function target() {}')])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

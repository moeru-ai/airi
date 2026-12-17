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

const exportOrigin = saved('origin.ts', 'export function f() {}')
const exportBarrel = saved('barrel.ts', 'export { f } from "./origin"')

function lookupExportKey(name: string, listed: SourceItem[], suffix = '', paths: Record<string, string[]> = {}) {
  const source = saved('use.ts', `import * as ns from "./barrel"\nns[${JSON.stringify(name)}](1)${suffix}`)
  return resolveSaved([...listed, source], source, { line: 1, character: 4 }, paths)
}

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4961648819
// ROOT CAUSE:
// TypeScript stops at the export alias for a string key. Ask for the definition at that alias name.
it('finds the same approved definition for a string key and a property name', () => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["f"]()\nns.f()')
  const listed = [exportBarrel, exportOrigin, source]
  const keyed = resolveSaved(listed, source, { line: 1, character: 4 }, {})
  const dotted = resolveSaved(listed, source, { line: 2, character: 3 }, {})

  expect(keyed.status).toBe('resolved')
  expect(keyed.candidates).toEqual([{
    filePath: exportOrigin.path,
    revision: exportOrigin.revision,
    range: { start: { line: 0, character: 16 }, end: { line: 0, character: 17 } },
  }])
  expect(dotted.candidates).toEqual(keyed.candidates)
})

it.each([
  ['renamed', 'g', [saved('barrel.ts', 'export { f as g } from "./origin"'), exportOrigin], 'origin.ts'],
  ['quoted', 'custom-f', [saved('barrel.ts', 'export { f as "custom-f" } from "./origin"'), exportOrigin], 'origin.ts'],
  ['local', 'g', [saved('barrel.ts', 'function f() {}\nexport { f as g }')], 'barrel.ts'],
  ['two-barrel', 'h', [
    saved('barrel.ts', 'export { g as h } from "./middle"'),
    saved('middle.ts', 'export { f as g } from "./origin"'),
    exportOrigin,
  ], 'origin.ts'],
] as const)('follows a %s export to its definition', (_label, name, listed, path) => {
  const result = lookupExportKey(name, [...listed])
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([{ filePath: path }])
})

it.each([
  ['unlisted origin', [exportBarrel]],
  ['unlisted barrel', [exportOrigin]],
  ['missing export', [exportBarrel, saved('origin.ts', 'export function other() {}')]],
  ['unlisted intermediate', [saved('barrel.ts', 'export { f } from "./middle"'), exportOrigin]],
  ['cycle', [exportBarrel, saved('origin.ts', 'export { f } from "./barrel"')]],
] as const)('keeps %s partial without an alias candidate', (_label, listed) => {
  const result = lookupExportKey('f', [...listed])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('keeps an approved declaration partial if another import is missing', () => {
  const result = lookupExportKey('f', [exportBarrel, exportOrigin], '\nimport "./not-listed"')
  expect(result.status).toBe('partial')
  expect(result.candidates).toMatchObject([{ filePath: exportOrigin.path }])
})

it('does not choose among multiple declaration ranges for a string key', () => {
  const overloads = saved('origin.ts', [
    'export function f(x: string): string',
    'export function f(x: number): number',
    'export function f(x: unknown) { return x }',
  ].join('\n'))
  const result = lookupExportKey('f', [exportBarrel, overloads])
  expect(result.status).toBe('ambiguous')
  expect(result.candidates.map(candidate => candidate.range.start.line)).toEqual([0, 1, 2])
})

it('keeps a computed key on its own variable rather than an export', () => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nconst selected = "f"\nns[selected]()')
  const result = resolveSaved([exportBarrel, exportOrigin, source], source, { line: 2, character: 3 }, {})
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([
    { filePath: source.path, range: { start: { line: 1, character: 6 }, end: { line: 1, character: 14 } } },
  ])
})

it.each([
  ['unlisted path', []],
  ['shadowed path', [exportOrigin]],
] as const)('keeps an ambient declaration out of a direct export with an explicit %s', (_label, files) => {
  const barrel = saved('barrel.ts', 'export { f } from "unit-data"')
  const declaration = saved('ambient.d.ts', 'declare module "unit-data" { export function f(): void }')
  const paths = { 'unit-data': [inVirtualRoot('origin.ts')] }
  const result = lookupExportKey('f', [barrel, declaration, ...files], '', paths)
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('keeps another approved export if an unrelated explicit alias fails', () => {
  const declaration = saved('ambient.d.ts', 'declare module "unit-data" { export const other: string }')
  const paths = { 'unit-data': [inVirtualRoot('missing.ts')] }
  const result = lookupExportKey('f', [exportBarrel, exportOrigin, declaration], '\nimport "unit-data"', paths)
  expect(result.status).toBe('partial')
  expect(result.candidates).toMatchObject([{ filePath: exportOrigin.path }])
})

const defaultOrigin = saved('origin.ts', 'export default function f() {}')

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4962553728
// ROOT CAUSE:
// A string key can stop at the default assignment. Ask TypeScript for its approved binding.
it.each([
  ['local identifier', 'function f() {}\nexport default f', [], 'barrel.ts'],
  ['default import', 'import f from "./origin"\nexport default f', [defaultOrigin], 'origin.ts'],
  ['named import', 'import { f as local } from "./origin"\nexport default local', [exportOrigin], 'origin.ts'],
  ['namespace object', 'import * as local from "./origin"\nexport default local', [exportOrigin], 'origin.ts'],
  ['namespace member', 'import * as local from "./origin"\nexport default local.f', [exportOrigin], 'origin.ts'],
  ['nested namespace member', 'import * as local from "./origin"\nexport default local.ns.f', [
    saved('origin.ts', 'export namespace ns { export function f() {} }'),
  ], 'origin.ts'],
  ['named declaration', 'export default function f() {}', [], 'barrel.ts'],
  ['anonymous declaration', 'export default function () {}', [], 'barrel.ts'],
  ['expression', 'export default () => {}', [], 'barrel.ts'],
  ['re-export', 'export { f as default } from "./origin"', [exportOrigin], 'origin.ts'],
] as const)('agrees on the saved default from a %s', (_label, text, other, path) => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["default"]\nns.default')
  const snapshots = [saved('barrel.ts', text), ...other, source]
  const keyed = resolveSaved(snapshots, source, { line: 1, character: 4 }, {})
  const dotted = resolveSaved(snapshots, source, { line: 2, character: 3 }, {})
  expect(keyed.status).toBe('resolved')
  expect(keyed.candidates).toMatchObject([{ filePath: path }])
  expect(keyed.candidates).toEqual(dotted.candidates)
})

it.each([
  ['missing local', 'export default missing', []],
  ['unlisted default import', 'import f from "./origin"\nexport default f', []],
  ['unlisted namespace member', 'import * as local from "./origin"\nexport default local.f', []],
  ['missing named export', 'import { f } from "./origin"\nexport default f', [
    saved('origin.ts', 'export function other() {}'),
  ]],
] as const)('keeps a %s default assignment partial', (_label, text, other) => {
  const result = lookupExportKey('default', [saved('barrel.ts', text), ...other])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it.each([
  ['identifier with an unlisted mapping', 'import { f } from "unit-data"\nexport default f', []],
  ['identifier with a shadowed mapping', 'import { f } from "unit-data"\nexport default f', [exportOrigin]],
  ['property with an unlisted mapping', 'import * as local from "unit-data"\nexport default local.f', []],
] as const)('does not substitute ambient context for a default %s', (_label, text, other) => {
  const declaration = saved('ambient.d.ts', 'declare module "unit-data" { export function f(): void }')
  const barrel = saved('barrel.ts', text)
  const result = lookupExportKey('default', [barrel, declaration, ...other], '', { 'unit-data': [inVirtualRoot('origin.ts')] })
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('keeps a computed default key on its own variable', () => {
  const barrel = saved('barrel.ts', 'function f() {}\nexport default f')
  const source = saved('use.ts', 'import * as ns from "./barrel"\nconst key = "default"\nns[key]')
  const result = resolveSaved([barrel, source], source, { line: 2, character: 3 }, {})
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([
    { filePath: source.path, range: { start: { line: 1, character: 6 }, end: { line: 1, character: 9 } } },
  ])
})

const namespaceBarrel = saved('barrel.ts', 'export * as sub from "./origin"')

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4963293134
// ROOT CAUSE:
// TypeScript stops at the namespace export for a string key. Follow the approved export.
it.each([
  ['identifier name', namespaceBarrel.text, exportOrigin],
  ['escaped name', 'export * as s\\u0075b from "./origin"', exportOrigin],
  ['quoted name', 'export * as "sub" from "./origin"', exportOrigin],
  ['module.exports assignment', 'export * as sub from "./origin.cjs"', saved('origin.cjs', 'const other = 1\nfunction f() {}\nmodule.exports = f')],
  ['export equals declaration', namespaceBarrel.text, saved('origin.d.ts', 'declare function f(): void\nexport = f')],
] as const)('uses the compiler target for a namespace export: %s', (_label, text, origin) => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["sub"]\nns.sub')
  const listed = [saved('barrel.ts', text), origin, source]
  const keyed = resolveSaved(listed, source, { line: 1, character: 4 }, {})
  const dotted = resolveSaved(listed, source, { line: 2, character: 3 }, {})
  expect(keyed.status).toBe('resolved')
  expect(keyed.candidates).toMatchObject([{ filePath: origin.path, revision: origin.revision }])
  expect(keyed.candidates).toEqual(dotted.candidates)
})

it('follows a quoted nonidentifier namespace export to its approved module', () => {
  const barrel = saved('barrel.ts', 'export * as "sub-part" from "./origin"')
  const result = lookupExportKey('sub-part', [barrel, exportOrigin])
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([{ filePath: exportOrigin.path }])
})

it('follows the selected namespace in a nested export', () => {
  const barrel = saved('barrel.ts', 'export * as sub from "./middle"')
  const middle = saved('middle.ts', 'export * as part from "./origin"')
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["sub"]["part"]\nns.sub.part')
  const all = [barrel, middle, exportOrigin, source]
  const result = resolveSaved(all, source, { line: 1, character: 11 }, {})
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([{ filePath: exportOrigin.path }])
  expect(result.candidates).toEqual(resolveSaved(all, source, { line: 2, character: 7 }, {}).candidates)

  const omitted = resolveSaved([barrel, middle, source], source, { line: 1, character: 11 }, {})
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it.each([
  ['unlisted namespace source', [namespaceBarrel]],
  ['unlisted namespace barrel', [exportOrigin]],
  ['source without a module', [namespaceBarrel, saved('origin.ts', 'function f() {}')]],
  ['type-only namespace in a value position', [saved('barrel.ts', 'export type * as sub from "./origin"'), exportOrigin]],
  ['quoted namespace with a different resolved symbol', [
    saved('barrel.ts', 'export * as "sub" from "./origin"'),
    saved('origin.d.ts', 'declare function f(): void\nexport = f'),
  ]],
] as const)('keeps a %s partial', (_label, listed) => {
  const result = lookupExportKey('sub', [...listed])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('does not substitute an ambient module for an explicit namespace export path', () => {
  const barrel = saved('barrel.ts', 'export * as "sub" from "unit-data"')
  const declaration = saved('ambient.d.ts', 'declare module "unit-data" { export function f(): void }')
  const paths = { 'unit-data': [inVirtualRoot('origin.ts')] }
  const target = lookupExportKey('sub', [barrel, declaration, exportOrigin], '', paths)
  expect(target.status).toBe('partial')
  expect(target.candidates).toEqual([])
  const unlisted = lookupExportKey('sub', [barrel, declaration], '', paths)
  expect(unlisted.status).toBe('partial')
  expect(unlisted.candidates).toEqual([])
})

it('does not infer a namespace from a constructed key', () => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["su" + "b"]')
  const result = resolveSaved([namespaceBarrel, exportOrigin, source], source, { line: 1, character: 4 }, {})
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

const localNamespace = 'namespace N { export const x = 1 }'
const nestedNamespace = 'namespace N { export namespace Inner { export const x = 1 } }'
const namespaceSource = saved('origin.ts', `export ${nestedNamespace}`)

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4963602051
// ROOT CAUSE:
// A string key can stop at the import-equals alias. Ask for the definition at the exported name.
it.each([
  ['local namespace', `${localNamespace}\nexport import sub = N`, [], 'barrel.ts', 10],
  ['qualified namespace', `${nestedNamespace}\nexport import sub = N.Inner`, [], 'barrel.ts', 31],
  ['escaped name', `${localNamespace}\nexport import s\\u0075b = N`, [], 'barrel.ts', 10],
  ['approved global declaration', 'export import sub = N.Inner', [saved('global.d.ts', nestedNamespace)], 'global.d.ts', 31],
  ['namespace import root', 'import * as local from "./origin"\nexport import sub = local.N.Inner', [namespaceSource], 'origin.ts', 38],
  ['named import root', 'import { N as local } from "./origin"\nexport import sub = local.Inner', [namespaceSource], 'origin.ts', 38],
] as const)('finds the original declaration from an exported import-equals alias: %s', (_label, text, other, path, column) => {
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["sub"]\nns.sub')
  const listed = [saved('barrel.ts', text), ...other, source]
  const result = resolveSaved(listed, source, { line: 1, character: 4 }, {})
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([{ filePath: path, range: { start: { line: 0, character: column } } }])
  expect(result.candidates).toEqual(resolveSaved(listed, source, { line: 2, character: 3 }, {}).candidates)
})

it.each([
  ['non-exported alias', `${localNamespace}\nimport sub = N\nexport const unrelated = 2`, []],
  ['missing namespace', 'export import sub = N.Inner', []],
  ['missing member', `${nestedNamespace}\nexport import sub = N.Unknown`, []],
  ['unlisted import root', 'import * as local from "./origin"\nexport import sub = local.N.Inner', []],
  ['plain value', 'const N = { x: 1 }\nexport import sub = N', []],
  ['alias cycle', 'export import sub = another; import another = sub;', []],
] as const)('does not claim an import-equals target for a %s', (_label, text, other) => {
  const result = lookupExportKey('sub', [saved('barrel.ts', text), ...other])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('does not use an ambient module in place of an explicit mapping on the alias root', () => {
  const barrel = saved('barrel.ts', 'import * as local from "unit-data"\nexport import sub = local.Inner')
  const ambient = saved('ambient.d.ts', 'declare module "unit-data" { export namespace Inner { const x: number } }')
  const paths = { 'unit-data': [inVirtualRoot('origin.ts')] }
  const approved = lookupExportKey('sub', [barrel, ambient])
  expect(approved.status).toBe('resolved')
  expect(approved.candidates).toMatchObject([{ filePath: ambient.path }])

  for (const files of [[barrel, ambient], [barrel, ambient, namespaceSource]]) {
    const blocked = lookupExportKey('sub', files, '', paths)
    expect(blocked.status).toBe('partial')
    expect(blocked.candidates).toEqual([])
  }
})

it('does not infer a namespace alias from a constructed key', () => {
  const barrel = saved('barrel.ts', `${localNamespace}\nexport import sub = N`)
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["su" + "b"]')
  const result = resolveSaved([barrel, source], source, { line: 1, character: 4 }, {})
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

it('follows an approved external import-equals alias in a declaration file', () => {
  const barrel = saved('barrel.d.ts', 'export import sub = require("./origin")')
  const declaration = saved('origin.d.ts', 'declare namespace N { const x: number }\nexport = N')
  const source = saved('use.ts', 'import * as ns from "./barrel"\nns["sub"]\nns.sub')
  const listed = [barrel, declaration, source]
  const position = { line: 1, character: 4 }
  const result = resolveSaved(listed, source, position, {})
  expect(result.status).toBe('resolved')
  expect(result.candidates).toMatchObject([{ filePath: declaration.path, revision: declaration.revision }])
  expect(result.candidates).toEqual(resolveSaved(listed, source, { line: 2, character: 3 }, {}).candidates)

  const omitted = resolveSaved([barrel, source], source, position, {})
  expect(omitted.status).toBe('partial')
  expect(omitted.candidates).toEqual([])
})

it('does not widen external import-equals aliases in implementation files', () => {
  const barrel = saved('barrel.ts', 'export import sub = require("./origin.cjs")')
  const origin = saved('origin.cjs', 'module.exports = function f() {}')
  const result = lookupExportKey('sub', [barrel, origin])
  expect(result.status).toBe('partial')
  expect(result.candidates).toEqual([])
})

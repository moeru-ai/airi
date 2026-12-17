import type { SavedSource } from './saved-source-scope'

import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { performance } from 'node:perf_hooks'

import ts from 'typescript'

import * as v from 'valibot'

import { isScopedRelativePath, SavedSourceScope } from './saved-source-scope'

const virtualRoot = '/airi-snapshot'
const fileCountLimit = 64
const byteLimit = 4_194_304
const offset = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_048_576))
const request = v.strictObject({
  filePath: v.pipe(v.string(), v.maxLength(512)),
  position: v.strictObject({ line: offset, character: offset }),
  revision: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
})

interface Binding {
  project: string
  scope: string
  files: readonly string[]
  aliases?: readonly string[]
}

type Status = 'resolved' | 'ambiguous' | 'partial' | 'stale' | 'unavailable'

function virtualPath(filePath: string) {
  return [virtualRoot, filePath].join('/')
}

export function parseSnapshotAliases(entries: readonly string[]) {
  if (entries.length > 16)
    return
  const paths = new Map<string, string[]>()
  for (const entry of entries) {
    const [key, target, extra] = entry.split('=')
    if (!key || !target || extra !== undefined || paths.has(key))
      return

    const wildcard = key.endsWith('/*')
    if (wildcard !== target.endsWith('/*')
      || !isScopedRelativePath(wildcard ? key.slice(0, -2) : key)
      || !isScopedRelativePath(wildcard ? target.slice(0, -2) : target)) {
      return
    }
    paths.set(key, [virtualPath(target)])
  }
  return Object.fromEntries(paths)
}

function anchor(saved: SavedSource, file: ts.SourceFile, span: ts.TextSpan) {
  const end = span.start + span.length
  if (span.start < 0 || span.length <= 0 || end > file.text.length)
    return
  return {
    filePath: saved.filePath,
    range: {
      start: file.getLineAndCharacterOfPosition(span.start),
      end: file.getLineAndCharacterOfPosition(end),
    },
    revision: saved.revision,
  }
}

type Anchor = NonNullable<ReturnType<typeof anchor>>

function evidence(status: Status, indexRevision = 'unknown', source?: Anchor, candidates: Anchor[] = []) {
  return {
    provider: 'typescript-language-service',
    coverage: 'explicit_saved_files',
    status,
    indexRevision,
    ...(source ? { source } : {}),
    candidates,
  }
}

function inspectSnapshot(
  files: ReadonlyMap<string, SavedSource>,
  saved: SavedSource,
  position: v.InferOutput<typeof request>['position'],
  paths: Record<string, string[]>,
  incomplete: boolean,
) {
  const options: ts.CompilerOptions = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noLib: true,
    paths,
    types: [],
  }
  const directories = new Set([virtualRoot])
  for (const path of files.keys()) {
    for (let dir = posix.dirname(path); dir !== virtualRoot; dir = posix.dirname(dir))
      directories.add(dir)
  }
  const expiresAt = performance.now() + 5_000
  // All file access from TypeScript ends in this in-memory host.
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getCurrentDirectory: () => virtualRoot,
    getDefaultLibFileName: () => virtualPath('unavailable.d.ts'),
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: name => files.get(name)?.revision ?? '',
    getScriptSnapshot: (name) => {
      const file = files.get(name)
      return file ? ts.ScriptSnapshot.fromString(file.text) : undefined
    },
    useCaseSensitiveFileNames: () => true,
    fileExists: name => files.has(name),
    readFile: name => files.get(name)?.text,
    directoryExists: name => directories.has(name),
    getDirectories: () => [],
    readDirectory: () => [],
    realpath: name => name,
    getCancellationToken: () => ({
      isCancellationRequested: () => performance.now() >= expiresAt,
    }),
    resolveModuleNames: (names, from) => names.map((name) => {
      const alias = Object.keys(paths).some(key => key.endsWith('/*') ? name.startsWith(key.slice(0, -1)) : name === key)
      const relative = name.startsWith('./') || name.startsWith('../')
      const resolved = (alias || relative) && !name.includes('\\')
        ? ts.resolveModuleName(name, from, options, host).resolvedModule
        : undefined
      if (resolved && files.has(resolved.resolvedFileName))
        return resolved

      incomplete = true
      return undefined
    }),
  }

  const indexRevision = createHash('sha256').update(JSON.stringify({
    typescript: ts.version,
    options,
    files: [...files].map(([path, entry]) => [path, entry.revision]),
  })).digest('hex')
  const service = ts.createLanguageService(host)
  try {
    const fileName = virtualPath(saved.filePath)
    const file = service.getProgram()?.getSourceFile(fileName)
    if (!file || (saved.lines[position.line]?.length ?? 0) <= position.character)
      return evidence('partial', indexRevision)
    const character = file.getPositionOfLineAndCharacter(position.line, position.character)
    const found = service.getDefinitionAndBoundSpan(fileName, character)
    if (!found || character < found.textSpan.start || character >= found.textSpan.start + found.textSpan.length)
      return evidence('partial', indexRevision)
    const source = anchor(saved, file, found.textSpan)
    const candidates = new Map<string, Anchor>()
    for (const definition of found.definitions ?? []) {
      const entry = files.get(definition.fileName)
      const target = service.getProgram()?.getSourceFile(definition.fileName)
      // An unresolved import can appear in the reply as a local alias, not its original definition.
      const candidate = entry && target && definition.kind !== ts.ScriptElementKind.alias
        ? anchor(entry, target, definition.textSpan)
        : undefined
      if (!candidate)
        incomplete = true
      else
        candidates.set(JSON.stringify(candidate.range) + candidate.filePath, candidate)
    }

    const values = [...candidates.values()]
    if (values.length > 1)
      return evidence('ambiguous', indexRevision, source, values)
    if (incomplete || values.length === 0)
      return evidence('partial', indexRevision, source, values)
    return evidence('resolved', indexRevision, source, values)
  }
  finally {
    service.dispose()
  }
}

/**
 * Resolves a saved reference using only the files the operator lists.
 * The index revision covers this virtual snapshot and options. It does not cover the workspace or editor buffers.
 */
export async function inspectSavedTypeScriptReference(binding: Binding, value: unknown, pinnedScope?: SavedSourceScope) {
  const input = v.safeParse(request, value)
  const paths = parseSnapshotAliases(binding.aliases ?? [])
  if (!input.success || !paths || binding.files.length >= fileCountLimit)
    return evidence('unavailable')

  const names = [...new Set([input.output.filePath, ...binding.files])].sort()
  if (names.some(name => !isScopedRelativePath(name)))
    return evidence('unavailable')

  try {
    const scope = pinnedScope ?? await SavedSourceScope.bind(binding.project, binding.scope)
    if (pinnedScope)
      await scope.checkBinding()
    const source = await scope.read(input.output.filePath)
    if (!source)
      return evidence('unavailable')
    if (source.revision !== input.output.revision)
      return evidence('stale')

    const snapshots = new Map<string, SavedSource>()
    let remaining = byteLimit - Number(source.identity.size)
    for (const name of names) {
      const saved = name === source.filePath ? source : await scope.read(name, remaining).catch(() => undefined)
      if (!saved)
        continue
      snapshots.set(virtualPath(name), saved)
      if (name !== source.filePath)
        remaining -= Number(saved.identity.size)
    }

    const result = inspectSnapshot(snapshots, source, input.output.position, paths, snapshots.size !== names.length)
    await scope.checkBinding()
    for (const saved of snapshots.values()) {
      if (!await scope.stillMatches(saved))
        return evidence('stale')
    }
    return result
  }
  catch {
    return evidence('unavailable')
  }
}

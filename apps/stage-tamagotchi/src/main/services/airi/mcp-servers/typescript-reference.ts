import type { SavedSource } from './saved-source-scope'

import { inVirtualRoot, navigation, resolveSaved } from '@proj-airi/saved-source-navigation'

import * as v from 'valibot'

import { isScopedRelativePath, SavedSourceScope } from './saved-source-scope'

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

function asSourceItem({ filePath: path, text, revision }: SavedSource) {
  return { path, text, revision }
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
    paths.set(key, [inVirtualRoot(target)])
  }
  return Object.fromEntries(paths)
}

/**
 * Resolves a saved reference using only the files the operator lists.
 * The index revision covers this virtual snapshot and options. It does not cover the workspace or editor buffers.
 */
export async function inspectSavedTypeScriptReference(binding: Binding, value: unknown, pinnedScope?: SavedSourceScope) {
  const input = v.safeParse(request, value)
  const paths = parseSnapshotAliases(binding.aliases ?? [])
  if (!input.success || !paths || binding.files.length >= fileCountLimit)
    return navigation('unavailable')

  const names = [...new Set([input.output.filePath, ...binding.files])].sort()
  if (names.some(name => !isScopedRelativePath(name)))
    return navigation('unavailable')

  try {
    const scope = pinnedScope ?? await SavedSourceScope.bind(binding.project, binding.scope)
    if (pinnedScope)
      await scope.checkBinding()
    const source = await scope.read(input.output.filePath)
    if (!source)
      return navigation('unavailable')
    if (source.revision !== input.output.revision)
      return navigation('stale')

    const snapshots: SavedSource[] = []
    let remaining = byteLimit - Number(source.identity.size)
    for (const name of names) {
      const saved = name === source.filePath ? source : await scope.read(name, remaining).catch(() => undefined)
      if (!saved)
        continue
      snapshots.push(saved)
      if (name !== source.filePath)
        remaining -= Number(saved.identity.size)
    }

    const result = resolveSaved(snapshots.map(asSourceItem), asSourceItem(source), input.output.position, paths)
    await scope.checkBinding()
    for (const saved of snapshots) {
      if (!await scope.stillMatches(saved))
        return navigation('stale')
    }
    if (snapshots.length !== names.length && result.status === 'resolved')
      return { ...result, status: 'partial' as const }
    return result
  }
  catch {
    return navigation('unavailable')
  }
}

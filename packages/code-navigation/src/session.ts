import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { platform } from 'node:process'

import * as v from 'valibot'

import { isRelativeName, Witness } from './disk'
import { inVirtualRoot, navigation, resolveSaved } from './navigation'
import { notComputed, offlineEvidence } from './offline'

const dataLimit = 4_194_304
const fileLimit = 1_048_576
const listLimit = 65_536
const utf8 = new TextDecoder('utf-8', { fatal: true })
const offset = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(fileLimit))
const manifestData = v.strictObject({
  files: v.pipe(v.array(v.pipe(v.string(), v.maxLength(512))), v.minLength(1), v.maxLength(64)),
  aliases: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(1025))), v.maxLength(16))),
})
const request = v.strictObject({
  filePath: v.pipe(v.string(), v.maxLength(512)),
  position: v.strictObject({ line: offset, character: offset }),
  revision: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
})

export interface SessionOptions {
  project: string
  scope: string
  manifest: string
  offlineScratch?: string
}

function ordered(names: string[]) {
  return names.every((name, index) => !index || name > (names[index - 1] ?? ''))
}

function pathsFrom(entries: string[]) {
  const mapping = new Map<string, string[]>()
  for (const entry of entries) {
    const [key, value, extra] = entry.split('=')
    if (!key || !value || extra !== undefined || mapping.has(key))
      throw new Error('Use unique key=target aliases.')
    const wildcard = key.endsWith('/*')
    if (wildcard !== value.endsWith('/*')
      || !isRelativeName(wildcard ? key.slice(0, -2) : key)
      || !isRelativeName(wildcard ? value.slice(0, -2) : value)) {
      throw new Error('Keep aliases in the source scope.')
    }
    mapping.set(key, [inVirtualRoot(value)])
  }
  return Object.fromEntries(mapping)
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** A preview has no authority outside this single local session. */
export async function prepareSession(options: SessionOptions) {
  if (!isAbsolute(options.project) || (platform === 'win32' && !/^[A-Z]:[/\\]/i.test(options.project))
    || !isRelativeName(options.scope) || !isRelativeName(options.manifest)
    || !options.manifest.endsWith('.json') || /(?:^|\/)(?:tsconfig|jsconfig|package)[.\w-]*\.json$/i.test(options.manifest)) {
    throw new Error('Provide a local project and a separate JSON source list.')
  }

  const project = resolve(options.project)
  const directory = join(project, options.scope)
  const scope = await Witness.take(directory, true)
  const manifest = await Witness.take(join(directory, options.manifest), false)
  const before = await manifest.bytes(listLimit)
  const list = v.parse(manifestData, JSON.parse(utf8.decode(before)))
  const aliases = list.aliases ?? []
  if (!ordered(list.files) || !ordered(aliases)
    || !list.files.every(name => isRelativeName(name) && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name))) {
    throw new Error('Use sorted, unique source names and aliases.')
  }

  const paths = pathsFrom(aliases)
  const witnesses = new Map<string, Witness>()
  let byteCount = 0n
  for (const name of list.files) {
    const item = await Witness.take(join(directory, name), false)
    byteCount += item.size
    if (item.size > BigInt(fileLimit) || byteCount > BigInt(dataLimit))
      throw new Error('The source list exceeds its byte limit.')
    witnesses.set(name, item)
  }
  const offlineScratch = options.offlineScratch
  const preview = Object.freeze({
    project,
    scope: options.scope,
    files: Object.freeze(list.files),
    aliases: Object.freeze(aliases),
    ...(offlineScratch ? { offlineDiagnostic: 'saved/final-newline', scratch: offlineScratch } : {}),
  })
  const challenge = `inspect ${randomBytes(4).toString('hex')}`
  let used = false

  async function checkSelection() {
    await scope.check()
    if (!(await manifest.bytes(listLimit)).equals(before))
      throw new Error('The list changed after preview.')
    for (const item of witnesses.values())
      await item.check()
  }

  return {
    preview,
    challenge,
    async lookup(confirmation: string, input: unknown) {
      if (used)
        return { status: 'not_approved' }
      used = true
      const parsed = v.safeParse(request, input)
      if (confirmation !== challenge || !parsed.success)
        return { status: 'not_approved' }
      const query = parsed.output
      const primary = witnesses.get(query.filePath)
      if (!primary)
        return { status: 'not_approved' }

      try {
        await checkSelection()
        const sourceBytes = await primary.bytes(fileLimit)
        const revision = digest(sourceBytes)
        if (revision !== query.revision)
          return { navigation: navigation('stale'), diagnostics: notComputed('source_stale') }

        const source = { path: query.filePath, text: utf8.decode(sourceBytes), revision }
        const items = []
        for (const [path, item] of witnesses) {
          if (path === source.path) {
            items.push(source)
            continue
          }
          const bytes = await item.bytes(fileLimit)
          items.push({ path, text: utf8.decode(bytes), revision: digest(bytes) })
        }
        const found = resolveSaved(items, source, query.position, paths)
        await checkSelection()
        const diagnostics = offlineScratch
          ? await offlineEvidence(project, offlineScratch, source.path, revision, sourceBytes, source.text)
          : notComputed('not_requested')
        await checkSelection()
        return { navigation: found, diagnostics }
      }
      catch {
        return { status: 'authorization_invalidated' }
      }
    },
  }
}

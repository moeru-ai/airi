import { randomBytes } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { platform } from 'node:process'

import * as v from 'valibot'

import { isScopedRelativePath, isScopedSourcePath, SavedPathPin, SavedSourceScope } from './saved-source-scope'
import { inspectSavedTypeScriptReference, parseSnapshotAliases } from './typescript-reference'

const manifestLimit = 65_536
const manifestData = v.strictObject({
  files: v.pipe(v.array(v.pipe(v.string(), v.maxLength(512))), v.minLength(1), v.maxLength(64)),
  aliases: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(1025))), v.maxLength(16))),
})

function strictlySorted(values: string[]) {
  return values.every((value, index) => index === 0 || value > (values[index - 1] ?? ''))
}

/**
 * Previews a local file list. Only this live object accepts its confirmation.
 * A JSON file or a digest never authorizes a source read.
 */
export async function prepareTypeScriptReferenceList(options: { project: string, scope: string, manifest: string }) {
  if (!isAbsolute(options.project) || !/^[\x20-\x7E]+$/.test(options.project)
    || (platform === 'win32' && !/^[A-Z]:[\\/]/i.test(options.project))
    || !isScopedRelativePath(options.scope) || !isScopedRelativePath(options.manifest)
    || !options.manifest.endsWith('.json') || /(?:^|\/)(?:tsconfig|jsconfig|package)(?:[.\w-]*)\.json$/i.test(options.manifest)) {
    throw new Error('Choose a local project and a source-relative list file.')
  }

  const project = resolve(options.project)
  const scope = options.scope
  const root = join(project, scope)
  const scopePin = await SavedPathPin.capture(root, true)
  const manifestPin = await SavedPathPin.capture(join(root, options.manifest), false)
  const bytes = await manifestPin.read(manifestLimit)
  if (!bytes)
    throw new Error('The list cannot be read.')
  const data = v.parse(manifestData, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  const aliases = data.aliases ?? []
  if (!strictlySorted(data.files) || !strictlySorted(aliases) || !parseSnapshotAliases(aliases) || !data.files.every(isScopedSourcePath))
    throw new Error('Use sorted, unique source names and valid aliases.')

  const pins = new Map<string, SavedPathPin>()
  let size = 0n
  for (const file of data.files) {
    const pin = await SavedPathPin.capture(join(root, file), false)
    size += pin.identity.size
    if (pin.identity.size > 1_048_576n || size > 4_194_304n)
      throw new Error('The source list exceeds its size limit.')
    pins.set(file, pin)
  }

  const preview = Object.freeze({
    project,
    scope,
    files: Object.freeze(data.files),
    aliases: Object.freeze(aliases),
  })
  const challenge = ['inspect', randomBytes(4).toString('hex')].join(' ')
  let used = false

  return {
    preview,
    challenge,
    async lookup(confirmation: string, request: { filePath: string, position: { line: number, character: number }, revision: string }) {
      if (used)
        return { status: 'not_approved' }
      used = true
      if (confirmation !== challenge || !pins.has(request.filePath))
        return { status: 'not_approved' }

      try {
        // Check every listed identity before the compiler can open any source.
        const current = await manifestPin.read(manifestLimit)
        if (!current?.equals(bytes))
          return { status: 'authorization_invalidated' }
        await scopePin.verify()
        for (const pin of pins.values())
          await pin.verify()
        const bound = (await SavedSourceScope.bind(project, scope)).withFilePins(pins)
        await scopePin.verify()
        const navigation = await inspectSavedTypeScriptReference({
          project,
          scope,
          files: preview.files.filter(file => file !== request.filePath),
          aliases: preview.aliases,
        }, request, bound)
        await manifestPin.verify()
        await scopePin.verify()
        return { navigation }
      }
      catch {
        return { status: 'authorization_invalidated' }
      }
    },
  }
}

import type { BigIntStats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { platform } from 'node:process'

const fileLimit = 1_048_576
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|node_modules)(?:\.|$)/i
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/

/** Accepts a relative path without hidden, device, or traversal components. */
export function isScopedRelativePath(path: string) {
  return path.length <= 512 && path.split('/').every(part =>
    /^[\p{L}\p{Nd}_@-][\p{L}\p{M}\p{Nd} .@_-]*$/u.test(part) && !/[. ]$/.test(part) && !reserved.test(part),
  )
}

function sameFile(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino
}

function sameVersion(before: BigIntStats, after: BigIntStats) {
  return sameFile(before, after) && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

/** Pins the identity of each literal path component without reading file data. */
export class SavedPathPin {
  private constructor(
    readonly path: string,
    readonly identity: BigIntStats,
    private readonly parts: ReadonlyArray<{ path: string, directory: boolean, identity: BigIntStats }>,
  ) {}

  static async capture(path: string, directory: boolean) {
    const root = parse(path).root
    const names = path.slice(root.length).split(sep).filter(Boolean)
    if (!isAbsolute(path) || resolve(path) !== path || names.length === 0 || names.length > 32)
      throw new Error('Use a normalized local path.')

    const components = [root]
    for (const name of names)
      components.push(join(components.at(-1)!, name))

    const parts: Array<{ path: string, directory: boolean, identity: BigIntStats }> = []
    // The chosen volume is the anchor. Check every named component below it.
    for (const [index, component] of components.slice(1).entries()) {
      const needDirectory = directory || index < components.length - 2
      const identity = await lstat(component, { bigint: true })
      if (identity.isSymbolicLink() || (needDirectory ? !identity.isDirectory() : !identity.isFile() || identity.nlink !== 1n))
        throw new Error('Use regular files and directories without links.')
      parts.push({ path: component, directory: needDirectory, identity })
    }
    return new SavedPathPin(path, parts.at(-1)!.identity, parts)
  }

  async verify() {
    for (const part of this.parts) {
      const now = await lstat(part.path, { bigint: true })
      const matches = part.directory
        ? now.isDirectory() && sameFile(part.identity, now)
        : now.isFile() && now.nlink === 1n && sameVersion(part.identity, now)
      if (now.isSymbolicLink() || !matches)
        throw new Error('A previewed path changed.')
    }
  }

  async read(maxBytes: number) {
    return (await readSavedBytes(this.path, this.identity, maxBytes, this))?.bytes
  }
}

async function readSavedBytes(file: string, before: BigIntStats, maxBytes: number, pin?: SavedPathPin) {
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes))
    return

  await pin?.verify()
  if (pin && !sameVersion(pin.identity, before))
    return
  const flags = platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await open(file, flags)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || !sameVersion(before, opened) || await realpath(file) !== file)
      return

    // Read at most the inspected size, even if another process grows the file.
    const bytes = Buffer.alloc(Number(opened.size))
    const { bytesRead } = await handle.read(bytes)
    const after = await stat(file, { bigint: true })
    if (bytesRead !== bytes.length || after.nlink !== 1n || !sameVersion(opened, after) || await realpath(file) !== file)
      return
    await pin?.verify()
    return { bytes, identity: after }
  }
  finally {
    await handle.close()
  }
}

export function isScopedSourcePath(path: string) {
  return isScopedRelativePath(path) && sourceExtension.test(path)
}

export interface SavedSource {
  filePath: string
  revision: string
  text: string
  lines: string[]
  identity: BigIntStats
}

/** Binds saved source reads to one canonical project and one source directory. */
export class SavedSourceScope {
  private constructor(
    readonly project: string,
    readonly scope: string,
    private readonly root: string,
    private readonly projectIdentity: BigIntStats,
    private readonly rootIdentity: BigIntStats,
    private readonly pins?: ReadonlyMap<string, SavedPathPin>,
  ) {}

  static async bind(project: string, scope: string) {
    // The installed server takes a project path in an HTTP header.
    if (!isAbsolute(project) || !/^[\x20-\x7E]+$/.test(project) || !isScopedRelativePath(scope)
      || (platform === 'win32' && !/^[A-Z]:[\\/]/i.test(project))) {
      throw new Error('Use a local project and a relative source directory.')
    }

    const canonical = await realpath(project)
    const root = join(canonical, scope)
    if (canonical !== resolve(project) || canonical.endsWith(' ') || await realpath(root) !== root
      || (platform !== 'win32' && canonical.includes('\\'))) {
      throw new Error('Use canonical project and source directories.')
    }

    const [projectIdentity, rootIdentity] = await Promise.all([stat(canonical, { bigint: true }), stat(root, { bigint: true })])
    if (!projectIdentity.isDirectory() || !rootIdentity.isDirectory())
      throw new Error('The project and source scope must be directories.')
    return new SavedSourceScope(canonical, scope, root, projectIdentity, rootIdentity)
  }

  get projectHeader() {
    return this.project.replaceAll('\\', '/')
  }

  async checkBinding() {
    const [project, root, projectIdentity, rootIdentity] = await Promise.all([
      realpath(this.project),
      realpath(this.root),
      stat(this.project, { bigint: true }),
      stat(this.root, { bigint: true }),
    ])
    if (project !== this.project || root !== this.root || !sameFile(this.projectIdentity, projectIdentity) || !sameFile(this.rootIdentity, rootIdentity))
      throw new Error('The project or source directory changed.')
  }

  async readProjectPath(path: string) {
    const normalized = path.replaceAll('\\', '/')
    if (!normalized.startsWith(`${this.scope}/`))
      return
    return this.read(normalized.slice(this.scope.length + 1))
  }

  withFilePins(pins: ReadonlyMap<string, SavedPathPin>) {
    return new SavedSourceScope(this.project, this.scope, this.root, this.projectIdentity, this.rootIdentity, new Map(pins))
  }

  async read(filePath: string, maxBytes = fileLimit): Promise<SavedSource | undefined> {
    if (!isScopedSourcePath(filePath))
      return
    const file = join(this.root, filePath)
    const pin = this.pins?.get(filePath)
    if (this.pins && pin?.path !== file)
      return
    await pin?.verify()
    if (await realpath(file) !== file)
      return

    const before = await stat(file, { bigint: true })
    const saved = await readSavedBytes(file, before, Math.min(fileLimit, maxBytes), pin)
    if (!saved)
      return
    const text = new TextDecoder('utf-8', { fatal: true }).decode(saved.bytes)
    return {
      filePath,
      text,
      lines: text.split(/\r\n?|\n/),
      revision: createHash('sha256').update(saved.bytes).digest('hex'),
      identity: saved.identity,
    }
  }

  async stillMatches(saved: SavedSource) {
    const current = await this.read(saved.filePath, Number(saved.identity.size)).catch(() => undefined)
    return current !== undefined && current.revision === saved.revision && sameVersion(saved.identity, current.identity)
  }
}

import type { BigIntStats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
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

  async read(filePath: string, maxBytes = fileLimit): Promise<SavedSource | undefined> {
    if (!isScopedRelativePath(filePath) || !sourceExtension.test(filePath))
      return

    const file = join(this.root, filePath)
    if (await realpath(file) !== file)
      return
    const before = await stat(file, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(Math.min(fileLimit, maxBytes)))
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

      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return {
        filePath,
        text,
        lines: text.split(/\r\n?|\n/),
        revision: createHash('sha256').update(bytes).digest('hex'),
        identity: after,
      }
    }
    finally {
      await handle.close()
    }
  }

  async stillMatches(saved: SavedSource) {
    const current = await this.read(saved.filePath, Number(saved.identity.size)).catch(() => undefined)
    return current !== undefined && current.revision === saved.revision && sameVersion(saved.identity, current.identity)
  }
}

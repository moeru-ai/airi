import type { BigIntStats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { platform } from 'node:process'

interface Stamp {
  path: string
  directory: boolean
  stat: BigIntStats
}

function matches(stamp: Stamp, actual: BigIntStats) {
  if (actual.isSymbolicLink() || actual.dev !== stamp.stat.dev || actual.ino !== stamp.stat.ino)
    return false
  if (stamp.directory)
    return actual.isDirectory()
  return actual.isFile() && actual.nlink === 1n && actual.size === stamp.stat.size
    && actual.mtimeNs === stamp.stat.mtimeNs && actual.ctimeNs === stamp.stat.ctimeNs
}

/** Captures the identities of literal components under a local volume root. */
export class Witness {
  private constructor(private readonly route: Stamp[], private readonly leaf: Stamp) {}

  get path() {
    return this.leaf.path
  }

  get size() {
    return this.leaf.stat.size
  }

  static async take(path: string, directory: boolean) {
    const root = parse(path).root
    const names = path.slice(root.length).split(sep).filter(Boolean)
    if (!isAbsolute(path) || resolve(path) !== path || names.length < 1 || names.length > 32)
      throw new Error('Use a normalized local path.')

    const route: Stamp[] = []
    let current = root
    for (const [index, name] of names.entries()) {
      current = join(current, name)
      const info = await lstat(current, { bigint: true })
      const stamp = { path: current, directory: directory || index < names.length - 1, stat: info }
      if (!matches(stamp, info))
        throw new Error('Links and non-regular files are not allowed.')
      route.push(stamp)
    }
    const leaf = route.at(-1)
    if (!leaf)
      throw new Error('The path has no named component.')
    return new Witness(route, leaf)
  }

  async check() {
    for (const stamp of this.route) {
      if (!matches(stamp, await lstat(stamp.path, { bigint: true })))
        throw new Error('An approved path changed.')
    }
  }

  async bytes(limit: number) {
    if (this.leaf.directory || this.size > BigInt(limit))
      throw new Error('The file exceeds the read limit.')
    await this.check()
    const flags = platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const stream = await open(this.path, flags)
    try {
      if (!matches(this.leaf, await stream.stat({ bigint: true })) || await realpath(this.path) !== this.path)
        throw new Error('The opened file differs from the approved file.')

      const buffer = Buffer.alloc(Number(this.size))
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await stream.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead)
          throw new Error('The file changed while it was read.')
        offset += bytesRead
      }
      if (!matches(this.leaf, await stream.stat({ bigint: true })))
        throw new Error('The file changed while it was read.')
      await this.check()
      return buffer
    }
    finally {
      await stream.close()
    }
  }
}

export function isRelativeName(name: string) {
  return name.length <= 512 && name.split('/').every(part =>
    /^[\p{L}\p{Nd}_@-][\p{L}\p{M}\p{Nd} .@_-]*$/u.test(part)
    && !/[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|node_modules)(?:\.|$)/i.test(part),
  )
}

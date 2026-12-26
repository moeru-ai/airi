import type { BigIntStats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { platform } from 'node:process'

import * as v from 'valibot'

const coordinate = v.pipe(v.number(), v.integer(), v.minValue(1))
const location = v.object({
  filePath: v.string(),
  startLine: coordinate,
  startColumn: coordinate,
  endLine: coordinate,
  endColumn: coordinate,
})

const reservedName = /^(?:con|prn|aux|nul|com\d|lpt\d|node_modules)(?:\.|$)/i
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/
const declaration = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+|abstract\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([$\w]+)(?![\\$\p{ID_Continue}\u200C\u200D])/u

function isRelativeName(path: string) {
  // The scope also enters a glob. Exclude glob tokens, hidden files and device names on all platforms.
  return path.length <= 512 && path.split('/').every(part =>
    /^[\w@-][\w.@-]*$/.test(part) && !part.endsWith('.') && !reservedName.test(part),
  )
}

function locateName(source: string, range: v.InferOutput<typeof location>, symbol: string) {
  const { startLine, startColumn, endLine, endColumn } = range
  const lines = source.split(/\r\n?|\n/)
  const first = lines[startLine - 1]
  const last = lines[endLine - 1]
  if (first == null || last == null || startColumn > first.length || endColumn > last.length + 1 || endLine < startLine)
    return

  // WebStorm can include the leading documentation in a declaration range.
  // Only inspect its first declaration header. A name in the body or a type argument is not a match.
  const span = lines.slice(startLine - 1, endLine).join('\n')
  const end = span.length - last.length + endColumn - 1
  let rest = span.slice(0, 8192).trimStart()
  while (rest.startsWith('/*') || rest.startsWith('//')) {
    const marker = rest.startsWith('/*') ? '*/' : '\n'
    const offset = rest.indexOf(marker, 2)
    if (offset < 0)
      return
    rest = rest.slice(offset + marker.length).trimStart()
  }

  const header = declaration.exec(rest)
  if (!header || header[1] !== symbol)
    return
  const nameEnd = Math.min(span.length, 8192) - rest.length + header[0].length
  if (nameEnd > end || nameEnd === 8192)
    return
  const nameStart = nameEnd - symbol.length
  // Variable ranges can start at the identifier, after the declaration keyword.
  if (nameStart < startColumn - 1 || (first.slice(0, startColumn - 1).trim() && nameStart !== startColumn - 1))
    return
  const before = span.slice(0, nameStart)
  return { line: startLine + before.split('\n').length - 1, column: before.length - before.lastIndexOf('\n') }
}

interface Reference {
  filePath: string
  line: number
  column: number
  sha256: string
  symbol: string
}

function sameVersion(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino
    && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs
}

/** A scope binds one saved directory to the process. Links and directory replacements invalidate the binding. */
export class SourceScope {
  private constructor(readonly project: string, readonly scope: string, private readonly root: string, private readonly dev: bigint, private readonly ino: bigint) {}

  static async bind(project: string, scope: string) {
    if (!isAbsolute(project) || !isRelativeName(scope) || !/^[\x20-\x7E]+$/.test(project))
      throw new Error('Invalid WebStorm project or source directory.')
    if (platform === 'win32' && !/^[A-Z]:[\\/]/i.test(project))
      throw new Error('Use a local drive path.')

    const canonical = await realpath(project)
    if (canonical !== resolve(project) || canonical.endsWith(' ') || (platform !== 'win32' && canonical.includes('\\')))
      throw new Error('Use the canonical WebStorm project path.')
    const root = join(canonical, scope)
    const identity = await stat(root, { bigint: true })
    if (!identity.isDirectory() || await realpath(root) !== root)
      throw new Error('Use a real source directory.')
    return new SourceScope(canonical.replaceAll('\\', '/'), scope, root, identity.dev, identity.ino)
  }

  async checkBinding() {
    const current = await stat(this.root, { bigint: true })
    if (current.dev !== this.dev || current.ino !== this.ino || await realpath(this.root) !== this.root)
      throw new Error('The source directory changed.')
  }

  /** Match a search range against the first declaration header on disk. */
  async match(item: unknown, symbol: string) {
    const parsed = v.safeParse(location, item)
    if (!parsed.success)
      return
    const saved = await this.read(parsed.output.filePath)
    if (!saved)
      return
    const position = locateName(saved.text, parsed.output, symbol)
    if (position)
      return { filePath: saved.filePath, ...position, sha256: saved.sha256 }
  }

  /** Require the exact spelling at the caller's UTF-16 position before asking the IDE. */
  async bindReference(input: Reference) {
    if (!isRelativeName(input.filePath))
      return
    const filePath = `${this.scope}/${input.filePath}`
    const saved = await this.read(filePath)
    if (!saved || saved.sha256 !== input.sha256)
      return
    const line = saved.text.split(/\r\n?|\n/)[input.line - 1]
    if (!line || line.includes('\\u'))
      return

    for (const token of line.matchAll(/[$\p{ID_Continue}\u200C\u200D]+/gu)) {
      if (token[0] === input.symbol && token.index < input.column && token.index + token[0].length >= input.column) {
        return {
          position: { filePath, line: input.line, column: input.column },
          stillMatches: async () => {
            const current = await this.read(filePath)
            return current && sameVersion(saved.identity, current.identity) && current.sha256 === saved.sha256
          },
        }
      }
    }
  }

  /** WebStorm supplies a line, not a column or an index revision. Match the declaration name at that line. */
  async matchTarget(path: string, line: number, symbol: string) {
    const saved = await this.read(path)
    if (!saved)
      return
    const original = saved.text.split(/\r\n?|\n/)[line - 1]
    const header = original?.trimStart()
    if (!header)
      return
    const match = declaration.exec(header)
    if (match?.[1] !== symbol)
      return
    const column = original.length - header.length + match[0].length - symbol.length + 1
    return { filePath: saved.filePath, line, column, sha256: saved.sha256 }
  }

  private async read(projectFile: string) {
    const path = projectFile.replaceAll('\\', '/')
    if (!path.startsWith(`${this.scope}/`) || !isRelativeName(path) || !sourceExtension.test(path))
      return

    const filePath = path.slice(this.scope.length + 1)
    const file = join(this.root, filePath)
    if (await realpath(file) !== file)
      return
    const before = await stat(file, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > 1_048_576n)
      return

    const handle = await open(file, 'r')
    try {
      // Compare the open handle to the scoped path before reading. Bound the read even if the file grows.
      const opened = await handle.stat({ bigint: true })
      if (!sameVersion(before, opened) || await realpath(file) !== file)
        return
      const bytes = Buffer.alloc(Number(before.size))
      const { bytesRead } = await handle.read(bytes)
      const after = await stat(file, { bigint: true })
      if (bytesRead !== bytes.length || !sameVersion(before, after) || await realpath(file) !== file)
        return

      return {
        identity: after,
        filePath,
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    }
    finally {
      await handle.close()
    }
  }
}

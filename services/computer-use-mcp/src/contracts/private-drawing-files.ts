import type { FileHandle } from 'node:fs/promises'

import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Close every handle, including the rest of the set after a failed close. */
export async function releaseDrawings<T>(files: Map<T, FileHandle>) {
  const results = await Promise.allSettled(Array.from(files.values(), file => file.close()))
  files.clear()
  if (results.some(result => result.status === 'rejected'))
    throw new Error('Could not close all drawing files.')
}

/** Open optional read-only handles for the observer. Remove all names before the first content write. */
export async function reserveDrawings<T extends string>(sheets: readonly T[], readers?: Map<T, FileHandle>) {
  if (readers?.size || new Set(sheets).size !== sheets.length)
    throw new Error('Drawing reservations need an empty reader set and unique keys.')

  const files = new Map<T, FileHandle>()
  const temp = tmpdir()
  if (!isAbsolute(temp) || temp.startsWith('\\\\') || temp.startsWith('//'))
    throw new Error('The drawing demo needs a local temporary directory.')

  const root = await mkdtemp(join(await realpath(temp), 'airi-drawing-'))
  const original = await lstat(root, { bigint: true })
  async function checkRoot() {
    const current = await lstat(root, { bigint: true })
    if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino || await realpath(root) !== root)
      throw new Error('The temporary drawing directory changed.')
  }

  async function removeReservation(name: string, file: FileHandle) {
    await checkRoot()
    const entry = await lstat(name, { bigint: true })
    const handle = await file.stat({ bigint: true })
    if (!entry.isFile() || entry.nlink !== 1n || entry.ino !== handle.ino || entry.dev !== handle.dev || handle.size !== 0n)
      throw new Error('The drawing file is not private.')

    await unlink(name)
  }

  try {
    await checkRoot()
    if ((await readdir(root)).length)
      throw new Error('The temporary drawing directory is not empty.')

    for (const sheet of sheets) {
      const name = join(root, randomUUID())
      const file = await open(name, 'wx+', 0o600)
      files.set(sheet, file)
      try {
        if (readers) {
          await checkRoot()
          const reader = await open(name, 'r')
          readers.set(sheet, reader)
          const identity = await reader.stat({ bigint: true })
          const handle = await file.stat({ bigint: true })
          if (identity.dev !== handle.dev || identity.ino !== handle.ino)
            throw new Error('The drawing reader opened a different file.')
        }
      }
      finally {
        // Even a failed observer open leaves an empty file from the exclusive writer.
        await removeReservation(name, file)
      }
      if ((await file.stat()).nlink !== 0)
        throw new Error('Anonymous drawing files are unavailable.')
    }
    await checkRoot()
    await rmdir(root)
    return files
  }
  catch {
    await Promise.all([releaseDrawings(files), readers && releaseDrawings(readers)])
    // Never recurse into a changed or nonempty directory.
    await checkRoot()
    await rmdir(root)
    throw new Error('Could not reserve private drawing files.')
  }
}

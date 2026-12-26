import type { FileHandle } from 'node:fs/promises'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { drawingSource } from '../contracts/drawing-export-session'
import { releaseDrawings, reserveDrawings } from '../contracts/private-drawing-files'
import { readDrawings } from './read-pdf-drawings'

describe('drawing observer process', () => {
  it('reads the current bytes from independent read-only handles after each restart', async () => {
    const readers = new Map<string, FileHandle>()
    const files = await reserveDrawings(['source', 'pdf'], readers)
    try {
      const source = files.get('source')!
      const output = files.get('pdf')!
      const pair = { source: readers.get('source')!.fd, pdf: readers.get('pdf')!.fd }
      const initial = drawingSource('c')
      const edit = Buffer.from(initial.toString().replace('V24', 'V26'))
      const bytes = Buffer.from('opaque test bytes')
      await source.write(initial)
      await output.write(bytes)
      await expect(readers.get('pdf')!.write(bytes)).rejects.toThrow()

      const [first] = readDrawings([pair])
      expect(first?.sourceDigest).toBe(createHash('sha256').update(initial).digest('hex'))
      expect(first?.pdf).toBe(bytes.toString('base64'))
      expect(first?.pdfId).not.toBe(first?.sourceId)

      await source.write(edit, 0, edit.length, 0)
      const [second] = readDrawings([pair])
      expect(second?.sourceId).toBe(first?.sourceId)
      expect(second?.sourceDigest).toBe(createHash('sha256').update(edit).digest('hex'))
      expect(second?.sourceDigest).not.toBe(first?.sourceDigest)
      expect(second?.pdf).toBe(first?.pdf)
      expect(second?.pdfId).toBe(first?.pdfId)

      await output.truncate(0)
      expect(readDrawings([pair])).toEqual([null])
    }
    finally {
      await Promise.all([releaseDrawings(files), releaseDrawings(readers)])
    }
  }, 30000)

  it('rejects named files and oversized inputs without dropping an independent pair', async () => {
    const readers = new Map<string, FileHandle>()
    const files = await reserveDrawings(['source', 'pdf', 'large'], readers)
    try {
      await files.get('source')!.write('source bytes')
      await files.get('pdf')!.write('output bytes')
      await files.get('large')!.truncate(512 * 1024 + 1)
      const named = await open(new URL('../../fixtures/drawing-export-recovery.json', import.meta.url), 'r')
      try {
        const source = readers.get('source')!.fd
        const records = readDrawings([
          { source, pdf: named.fd },
          { source, pdf: readers.get('large')!.fd },
          { source, pdf: readers.get('pdf')!.fd },
        ])
        expect(records[0]).toBeNull()
        expect(records[1]).toBeNull()
        expect(records[2]?.pdf).toBe(Buffer.from('output bytes').toString('base64'))
      }
      finally {
        await named.close()
      }
    }
    finally {
      await Promise.all([releaseDrawings(files), releaseDrawings(readers)])
    }
  }, 15000)

  it('refuses duplicate reservations and leaves existing handles intact', async () => {
    await expect(reserveDrawings(['a', 'a'])).rejects.toThrow(/unique keys/)
    const files = await reserveDrawings(['a'])
    try {
      await expect(reserveDrawings(['b'], files)).rejects.toThrow(/empty reader set/)
      expect((await files.get('a')!.stat()).isFile()).toBe(true)
    }
    finally {
      await releaseDrawings(files)
    }
  })
})

import type { ExportFiles } from '@proj-airi/chat-importers'

import JSZip from 'jszip'

/**
 * The largest export file that the import opens. JSZip reads the whole file into memory, and a phone or a browser tab
 * stops at some hundred megabytes. See `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`.
 */
export const exportFileSizeLimitBytes = 512 * 1024 * 1024

/** The export file is larger than {@link exportFileSizeLimitBytes}. */
export class ExportFileTooLargeError extends Error {
  constructor() {
    super('The export file is too large')
    this.name = 'ExportFileTooLargeError'
  }
}

/**
 * Opens the export file of another AI app for `readExport` of `@proj-airi/chat-importers`.
 *
 * A `.zip` gives its files. Each other file counts as the chat file itself, so a user can also select the
 * `conversations.json` of an export that is already unpacked. Nothing is written to the device.
 *
 * This does not use `decodeZipFile` of `data-transfer`. That reader refuses a `.zip` with folder entries,
 * which is correct for an AIRI archive, and the exports of other apps have such entries.
 *
 * @throws {ExportFileTooLargeError} When the file is larger than the limit.
 */
export async function openExportFile(file: File): Promise<ExportFiles> {
  if (file.size > exportFileSizeLimitBytes)
    throw new ExportFileTooLargeError()

  if (!file.name.toLowerCase().endsWith('.zip')) {
    return {
      paths: ['conversations.json'],
      readText: () => file.text(),
    }
  }

  const zip = await JSZip.loadAsync(file)
  return {
    paths: Object.values(zip.files).filter(entry => !entry.dir).map(entry => entry.name),
    readText: async (path) => {
      const entry = zip.file(path)
      if (!entry)
        throw new Error(`The export has no file ${path}`)
      return await entry.async('string')
    },
  }
}

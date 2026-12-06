import type { ExportFiles, ImportedExport } from './types'

import { readChatGptExport } from './sources/chatgpt'
import { readClaudeExport } from './sources/claude'

export { parseProfileReply, profilePromptFor } from './profile'
export type { ProfileCategory, ProfileFact, ProfileLanguage, ProfileReply } from './profile'
export type { ChatSource, ExportFiles, ImportedChat, ImportedExport, ImportedGroup, ImportedMessage } from './types'

/** The files are not an export of an app that this package reads. */
export class UnknownExportError extends Error {
  constructor() {
    super('The files are not a chat export of a known app')
    this.name = 'UnknownExportError'
  }
}

/**
 * Both apps name their chat file `conversations.json`, so the content selects the reader.
 * Each reader resolves to `undefined` for the files of the other app.
 */
const readers = [readChatGptExport, readClaudeExport]

/**
 * Reads the export of another AI app. The content of the files selects the source.
 *
 * @throws {UnknownExportError} When no reader knows the files.
 */
export async function readExport(files: ExportFiles): Promise<ImportedExport> {
  for (const read of readers) {
    const result = await read(files)
    if (result)
      return result
  }
  throw new UnknownExportError()
}

import type { ExportFiles, ImportedExport } from './types'

import { readChatGptExport } from './sources/chatgpt'
import { readClaudeExport } from './sources/claude'
import { readDeepSeekExport } from './sources/deepseek'
import { readGrokExport } from './sources/grok'
import { readSillyTavernExport } from './sources/sillytavern'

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
 * Several apps name their chat file `conversations.json`, so the content selects the reader.
 * DeepSeek runs before ChatGPT because both use a `mapping` tree. Each reader resolves to
 * `undefined` for the files of other apps.
 */
const readers = [readDeepSeekExport, readChatGptExport, readClaudeExport, readGrokExport, readSillyTavernExport]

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

/** The apps whose export this package reads. */
export type ChatSource = 'chatgpt' | 'claude' | 'deepseek' | 'grok' | 'sillytavern'

/**
 * The files of an export. The caller owns the archive, for example an opened `.zip`.
 * The package asks for a file only by a path from `paths`.
 */
export interface ExportFiles {
  paths: readonly string[]
  readText: (path: string) => Promise<string>
}

export interface ImportedMessage {
  role: 'user' | 'assistant'
  text: string
  /** The thinking text that the assistant wrote before `text`. */
  reasoning?: string
  /** Unix time in milliseconds. Missing when the export gives no time for the message. */
  createdAt?: number
}

export interface ImportedChat {
  /** The id of the chat in its source. */
  id: string
  title?: string
  /** Unix time in milliseconds. */
  createdAt?: number
  /** Unix time in milliseconds. */
  updatedAt?: number
  /** In the order of the chat. Each message has text or reasoning. */
  messages: ImportedMessage[]
  /** The {@link ImportedGroup} that the export links this chat to. */
  groupId?: string
}

/**
 * An assistant with its own setup in the source: a project, or a custom GPT.
 *
 * - `project`: the export gives its name, and can give its instructions and memory.
 * - `gpt`: the export gives only an id, on each chat that used it.
 */
export interface ImportedGroup {
  id: string
  kind: 'project' | 'gpt'
  name?: string
  instructions?: string
  /** What the source remembered inside this group. */
  memory?: string
}

export interface ImportedExport {
  source: ChatSource
  chats: ImportedChat[]
  groups: ImportedGroup[]
  /** What the source remembered about the user across chats. */
  memory?: string
  /** The count of chats of the export that have no text, so `chats` leaves them out. */
  emptyChats: number
}

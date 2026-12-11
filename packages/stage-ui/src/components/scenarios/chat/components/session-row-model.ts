import type { SessionSearchMatch } from '../../../../stores/chat/session-search'
import type { ChatSessionMeta } from '../../../../types/chat-session'

/**
 * The height of a row in px, without the gap under it: a compact row and a full row. The title and the last message of a
 * row each take one line, so every row has this height. The list gives it to the rows that it has not drawn yet.
 */
export const SESSION_ROW_HEIGHT = { compact: 50, full: 80 } as const

/** A conversation preview that the session owner prepares for the conversation list. */
export interface SessionRow {
  meta: ChatSessionMeta
  preview: string
  /** The last message, for the second line of the row. Missing until the messages of the conversation load. */
  lastMessage?: string
  isActive: boolean
  /** The time of the last message, or the creation time of an empty conversation, in Unix milliseconds. */
  activityAt: number
  /** The short time of the row, for example `9:05 AM` today or `yesterday`. See `formatSessionRowTime`. */
  activityAtLabel: string
  /** The full date and time, for the tooltip of the row time and the menu of a touch row. */
  activityAtTitle: string
  /** The name of the character of the conversation. */
  characterName: string
  /** Why the conversation matches the search of the list. Set only while the list searches. */
  match?: SessionSearchMatch
}

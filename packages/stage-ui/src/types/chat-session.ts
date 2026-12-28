import type { VoiceInterruptionEvent } from '@proj-airi/core-agent'

import type { ChatHistoryItem } from './chat'

/** Storage and cross-window transport contain text diagnostics instead of live Error objects. */
export interface StoredVoiceInterruption extends Omit<VoiceInterruptionEvent, 'playback'> {
  playback: Omit<VoiceInterruptionEvent['playback'], 'error'> & { errorMessage?: string }
}

/**
 * Where a background task stands. `interrupted` means the owner stopped it or the app closed while it ran.
 */
export type ChatSessionTaskStatus = 'running' | 'done' | 'failed' | 'interrupted'

export interface ChatSessionTask {
  status: ChatSessionTaskStatus
  /** When the task started. */
  startedAt: number
  endedAt?: number
}

/** The import that added a session from another AI app. See `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`. */
export interface ChatSessionImportOrigin {
  /** The app that the chat comes from, for example `chatgpt`. */
  source: string
  /** The import. Its deletion removes each session with this id. */
  batchId: string
}

export interface ChatSessionMeta {
  sessionId: string
  userId: string
  characterId: string
  /** External scene identities that recover this session within its user and persona partition. */
  bindings?: string[]
  /** Session from which this conversation branch was copied. */
  parentSessionId?: string
  /** Excludes task branches from conversation navigation. */
  hidden?: boolean
  /** The recipe whose own space this session is. Its runs read the recipe's steps, and only the host starts them. */
  recipeId?: string
  /** The background task that this session runs. Each task has its own session, so the status stays after the task ends. */
  task?: ChatSessionTask
  title?: string
  /** Title waiting for cloud delivery. An empty string means clear the title. */
  cloudTitlePending?: string
  createdAt: number
  updatedAt: number
  /** Control events inform later agent requests without adding user messages. */
  controlEvents?: StoredVoiceInterruption[]
  /**
   * Cloud chat id assigned by the server once this session is mirrored to the
   * `chats` table. Set during cloud reconcile, persisted across reloads. When
   * absent the session is local-only.
   */
  cloudChatId?: string
  /**
   * Highest server-assigned `seq` we have already merged into local messages
   * for this session. Used as `afterSeq` when calling `pullMessages`. Stays
   * undefined for local-only sessions.
   *
   * @default undefined
   */
  cloudMaxSeq?: number
  /** When the owner pinned the conversation. The conversation list shows pinned conversations first. */
  pinnedAt?: number
  /**
   * The text of the conversation for its row in the list. The session store writes it with each save of the messages,
   * so the list needs no message records. This device only.
   */
  summary?: ChatSessionSummary
  /** When the owner archived the conversation. The conversation list moves it to its archive. */
  archivedAt?: number
  /** Set on a session that an import from another AI app added. The account stores it as client metadata of the chat. */
  imported?: ChatSessionImportOrigin
  /**
   * Set while the session has a local change that the account sync has not sent. Each local save of the session
   * increases it. A push clears it when the session did not change during the push.
   * See `docs/ai/adr/2026-12-06-account-sync.md`.
   */
  syncDirty?: number
  /**
   * The messages that the user deleted on this device and the account sync has not sent. Only these send a deletion.
   * A message that the device lacks without a record here is one that it lost, and the sync downloads it again.
   */
  deletedMessageIds?: string[]
  /**
   * The messages that a retry removed before the account took its new turn. The retry can still restore them. Until it
   * ends, their cards keep their views, and the account sync neither sends their deletion nor takes them as lost. In a
   * session that syncs, the retry moves them to `deletedMessageIds`.
   */
  provisionalDeletedMessageIds?: string[]
}

/**
 * Where the conversation list looks. The title of the list switches it.
 *
 * - `all`: every conversation that is not archived.
 * - `archive`: the archived conversations.
 */
export type ChatSessionsPlace = { kind: 'all' } | { kind: 'archive' }

/** What the row of a conversation shows. See {@link ChatSessionMeta.summary}. */
export interface ChatSessionSummary {
  /** The first message with text. An untitled conversation shows it as its title. */
  firstText?: string
  /** The last message with text. */
  lastText?: string
  /** Whether the user wrote the last message with text. */
  lastFromUser?: boolean
  /** The time of the last message of the user or the character. */
  lastAt?: number
}

export interface ChatSessionRecord {
  meta: ChatSessionMeta
  messages: ChatHistoryItem[]
}

export interface ChatCharacterSessionsIndex {
  activeSessionId: string
  sessions: Record<string, ChatSessionMeta>
}

export interface ChatSessionsIndex {
  userId: string
  characters: Record<string, ChatCharacterSessionsIndex>
}

export interface ChatSessionsExport {
  format: 'chat-sessions-index:v1'
  index: ChatSessionsIndex
  sessions: Record<string, ChatSessionRecord>
}

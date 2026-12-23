/** A literal fragment of a saved turn. Without a verified fragment, keep only the message identity. */
export interface MemorySource {
  sessionId: string
  messageId: string
  task?: boolean
  quote?: string
}

export interface MemoryRevision {
  /** The original correction when a later message resolved its target. */
  requestSource?: MemorySource
  description: string
  body: string
  updatedAt: number
  source?: MemorySource
  date?: string
}

export interface MemoryRange {
  start: number
  end: number
}

export interface MemoryErasureItem {
  allowWhole?: boolean
  key: string
  text: string
  kind: 'memory' | 'message' | 'tool'
  persona?: string
  range?: MemoryRange
  manual?: boolean
  source?: MemorySource
}

export interface MemoryErasurePreview {
  selectedMemoryIds?: string[]
  id: string
  token: string
  targets: MemoryErasureItem[]
  candidates: MemoryErasureItem[]
}

/** One remembered fact. A character keeps it on its own card. A general memory reaches every card. */
export interface MemoryEntry {
  requestSource?: MemorySource
  /** An erasure of any member applies to the entire group, including this entry. */
  mergedIds?: string[]
  /** History and quotations stay on the device that observed them. */
  history?: MemoryRevision[]
  source?: MemorySource
  disabled?: boolean
  /** The fact is gone. The owner still needs to select a fragment of a mixed local message. */
  erasurePending?: true
  /** A UUIDv7 that the store makes when it adds the entry. The index lists it, and tools address the entry by it. */
  id: string
  /** The index line: the fact itself when it fits in one line, or when the entry matters. */
  description: string
  body: string
  /** The character card that owns this memory. Without it, the owner made the memory general. */
  persona?: string
  /**
   * The day when the owner said the fact, as `YYYY-MM-DD`. An import from another AI app sets it from the evidence of
   * the fact. An entry that a character writes has none, and `updatedAt` is its only time.
   */
  date?: string
  updatedAt: number
}

/** A fact to save. The id of one of the card's own entries changes that entry. Without it, the write adds an entry. */
export interface MemoryWrite {
  id?: string
  description: string
  body: string
}

/** Serializable across windows. The chat writer commits these markers in its transaction. */
export interface MemoryErasureCommit {
  ids: string[]
  versions: Array<[string, number]>
  pending: MemoryEntry[]
}

export interface MemoryWritePlan {
  input: MemoryWrite
  source?: MemorySource
  requestSource?: MemorySource
  expectedVersion?: number
}

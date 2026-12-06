/**
 * One chat of `POST /api/v1/chats/batch`, with its own times and its messages.
 * See `server/docs/ai/adr/2026-12-06-chat-batch-write.md`.
 */
export interface ChatBatchInput {
  /** The id of the local session. The server uses it as the id of the cloud chat. */
  id: string
  title?: string
  /** ISO 8601 time. */
  createdAt: string
  /** ISO 8601 time. */
  updatedAt: string
  characterId?: string
  messages: Array<{
    id: string
    role: 'user' | 'assistant'
    content: string
    /** The ids of the uploaded images of the message. The server accepts at most four. */
    mediaIds?: string[]
    /** ISO 8601 time. */
    createdAt: string
  }>
}

/**
 * The limits of one batch request. The server accepts 50 chats, 5000 messages, and a body of 1 MB.
 * The byte limit here leaves room for the JSON of the chat fields and for multi-byte text.
 */
export interface BatchRequestLimits {
  chats: number
  messages: number
  bytes: number
}

export const batchRequestLimits: BatchRequestLimits = { chats: 50, messages: 5000, bytes: 600_000 }

const encoder = new TextEncoder()

function byteLengthOf(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length
}

/**
 * Splits chats into requests that the server accepts.
 *
 * A chat that does not fit in one request continues in the next request, with the same chat fields and its next
 * messages. The server adds the messages of such a part to the chat that the earlier part created. A message that is
 * larger than one request on its own is left out, and its id is in `skippedMessageIds`.
 */
export function splitBatchRequests(chats: readonly ChatBatchInput[], limits: BatchRequestLimits = batchRequestLimits) {
  const requests: ChatBatchInput[][] = []
  const skippedMessageIds: string[] = []
  let current: ChatBatchInput[] = []
  let bytes = 0
  let messages = 0

  function flush() {
    if (current.length > 0)
      requests.push(current)
    current = []
    bytes = 0
    messages = 0
  }

  for (const chat of chats) {
    const { messages: chatMessages, ...fields } = chat
    const fieldBytes = byteLengthOf({ ...fields, messages: [] })
    // Starts a part of this chat in the current request, or in a new request when the current one is full.
    const startPart = (): ChatBatchInput => {
      if (current.length >= limits.chats || bytes + fieldBytes > limits.bytes)
        flush()
      const started = { ...fields, messages: [] }
      current.push(started)
      bytes += fieldBytes
      return started
    }

    let part = startPart()
    for (const message of chatMessages) {
      const messageBytes = byteLengthOf(message) + 1
      if (fieldBytes + messageBytes > limits.bytes) {
        skippedMessageIds.push(message.id)
        continue
      }
      // A part can stay without messages at the end of a full request. The server then creates the chat there, and
      // the next part adds the messages.
      if (bytes + messageBytes > limits.bytes || messages >= limits.messages) {
        flush()
        part = startPart()
      }
      part.messages.push(message)
      bytes += messageBytes
      messages += 1
    }
  }
  flush()

  return { requests, skippedMessageIds }
}

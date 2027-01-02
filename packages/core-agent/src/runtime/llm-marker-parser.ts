const TAG_OPEN = '<|'
const TAG_CLOSE = '|>'
const ESCAPED_TAG_OPEN = '<{\'|\'}'
const ESCAPED_TAG_CLOSE = '{\'|\'}>'

/** A point in the text. The parser settles it once every literal before it is handled. */
interface MarkerFlush {
  settle: () => void
}

type MarkerToken
  = | { type: 'literal', value: string }
    | { type: 'special', value: string }
    | { type: 'flush', flush: MarkerFlush }

interface MarkerParserOptions {
  minLiteralEmitLength?: number
}

interface StreamController<T> {
  stream: ReadableStream<T>
  write: (value: T) => void
  close: () => void
  error: (err: unknown) => void
}

function createPushStream<T>(): StreamController<T> {
  let closed = false
  let controller: ReadableStreamDefaultController<T> | null = null

  const stream = new ReadableStream<T>({
    start(ctrl) {
      controller = ctrl
    },
    cancel() {
      closed = true
    },
  })

  return {
    stream,
    write(value) {
      if (!controller || closed)
        return
      controller.enqueue(value)
    },
    close() {
      if (!controller || closed)
        return
      closed = true
      controller.close()
    },
    error(err) {
      if (!controller || closed)
        return
      closed = true
      controller.error(err)
    },
  }
}

async function readStream<T>(stream: ReadableStream<T>, handler: (value: T) => Promise<void> | void) {
  const reader = stream.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done)
        break
      await handler(value as T)
    }
  }
  finally {
    reader.releaseLock()
  }
}

/**
 * The end of the JSON object or array that starts at `start`, after its `}` or `]`, or -1 while it is still open. `ACT`
 * takes an object, and `CALL` takes an array, for example `<|CALL ["wave"]|>`.
 */
function jsonPayloadEnd(text: string, start: number) {
  let depth = 0
  let inString = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (char === '\\')
        index++
      else if (char === '"')
        inString = false
      continue
    }
    if (char === '"')
      inString = true
    else if (char === '{' || char === '[')
      depth++
    else if ((char === '}' || char === ']') && --depth === 0)
      return index + 1
  }
  return -1
}

type MarkerRead
  = | { type: 'marker', special: string, length: number }
    | { type: 'wait' }
    | { type: 'unknown' }

const MARKER_HEAD = /^<\|[A-Z]+[ \t]*(?=[{[])/
const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r'])

/**
 * Reads a marker with a JSON payload, for example `<|ACT {"emotion":"happy"}|>` or `<|CALL ["wave"]|>`, at the start of
 * `text`.
 *
 * Models sometimes leave out the `>` or the whole `|>`, for example `<|ACT {"emotion":"happy"}|Hello`. The payload ends
 * where its braces close, so such a marker still ends there. The special gets the `|>` back, and the text after it stays
 * a literal. Without this, the parser waits for a `|>` that never comes and drops the rest of the reply.
 *
 * `ended` is true when no more text comes. Then a marker that stops after its payload also counts as complete.
 */
function readJsonMarker(text: string, ended: boolean): MarkerRead {
  const head = MARKER_HEAD.exec(text)
  if (!head)
    return { type: 'unknown' }
  const payloadEnd = jsonPayloadEnd(text, head[0].length)
  if (payloadEnd < 0)
    return { type: 'wait' }

  const special = `${text.slice(0, payloadEnd).trimEnd()}${TAG_CLOSE}`
  let next = payloadEnd
  while (next < text.length && JSON_WHITESPACE.has(text[next]))
    next++

  if (text.startsWith(TAG_CLOSE, next))
    return { type: 'marker', special, length: next + TAG_CLOSE.length }
  // The next chunk can complete `|>`, or an escaped `{'|'}>` that `consume` replaces once it is whole.
  const rest = text.slice(next)
  if (!ended && (TAG_CLOSE.startsWith(rest) || ESCAPED_TAG_CLOSE.startsWith(rest)))
    return { type: 'wait' }
  if (text[next] === '|')
    return { type: 'marker', special, length: next + 1 }
  return { type: 'marker', special, length: payloadEnd }
}

function createLlmMarkerParser(options?: MarkerParserOptions) {
  const minLiteralEmitLength = Math.max(1, options?.minLiteralEmitLength ?? 1)
  const tailLength = Math.max(TAG_OPEN.length - 1, ESCAPED_TAG_OPEN.length - 1)
  let buffer = ''
  let inTag = false

  return {
    async consume(textPart: string, onLiteral: (value: string) => Promise<void> | void, onSpecial: (value: string) => Promise<void> | void) {
      buffer += textPart
      buffer = buffer
        .replaceAll(ESCAPED_TAG_OPEN, TAG_OPEN)
        .replaceAll(ESCAPED_TAG_CLOSE, TAG_CLOSE)

      while (buffer.length > 0) {
        if (!inTag) {
          const openTagIndex = buffer.indexOf(TAG_OPEN)
          if (openTagIndex < 0) {
            if (buffer.length - tailLength >= minLiteralEmitLength) {
              const emit = buffer.slice(0, -tailLength)
              buffer = buffer.slice(-tailLength)
              await onLiteral(emit)
            }
            break
          }

          if (openTagIndex > 0) {
            const emit = buffer.slice(0, openTagIndex)
            buffer = buffer.slice(openTagIndex)
            await onLiteral(emit)
          }
          inTag = true
        }
        else {
          const marker = readJsonMarker(buffer, false)
          if (marker.type === 'wait')
            break
          if (marker.type === 'marker') {
            buffer = buffer.slice(marker.length)
            await onSpecial(marker.special)
            inTag = false
            continue
          }

          const closeTagIndex = buffer.indexOf(TAG_CLOSE)
          if (closeTagIndex < 0)
            break

          const emit = buffer.slice(0, closeTagIndex + TAG_CLOSE.length)
          buffer = buffer.slice(closeTagIndex + TAG_CLOSE.length)
          await onSpecial(emit)
          inTag = false
        }
      }
    },

    /**
     * Pass `onSpecial` only at the end of the stream. In the middle of the stream, an open marker can still get more text.
     */
    async flush(onLiteral: (value: string) => Promise<void> | void, onSpecial?: (value: string) => Promise<void> | void) {
      if (inTag && onSpecial) {
        const marker = readJsonMarker(buffer, true)
        if (marker.type === 'marker') {
          buffer = buffer.slice(marker.length)
          inTag = false
          await onSpecial(marker.special)
        }
      }
      if (!inTag && buffer.length > 0) {
        await onLiteral(buffer)
        buffer = ''
      }
    },
  }
}

function createLlmMarkerStream(input: ReadableStream<string | MarkerFlush>, options?: MarkerParserOptions) {
  const { stream, write, close, error } = createPushStream<MarkerToken>()
  const parser = createLlmMarkerParser(options)

  void readStream(input, async (chunk) => {
    if (typeof chunk !== 'string') {
      await parser.flush(async (literal) => {
        write({ type: 'literal', value: literal })
      })
      write({ type: 'flush', flush: chunk })
      return
    }
    await parser.consume(
      chunk,
      async (literal) => {
        if (!literal)
          return
        write({ type: 'literal', value: literal })
      },
      async (special) => {
        write({ type: 'special', value: special })
      },
    )
  })
    .then(async () => {
      await parser.flush(async (literal) => {
        if (!literal)
          return
        write({ type: 'literal', value: literal })
      }, async (special) => {
        write({ type: 'special', value: special })
      })
      close()
    })
    .catch((err) => {
      error(err)
    })

  return stream
}

/**
 * Creates a streaming parser for LLM responses with AIRI special markers.
 *
 * Use when:
 * - Handling streamed model output that may contain `<|...|>` markers.
 * - Literal text and special marker tokens need to be emitted separately.
 *
 * Expects:
 * - Callers feed chunks in order, call `flush()` where the text of a model step ends, and call `end()` once the model stream ends.
 *
 * Returns:
 * - A parser with `consume()`, `flush()`, and `end()` methods.
 */
export function useLlmmarkerParser(options: {
  onLiteral?: (literal: string) => void | Promise<void>
  onSpecial?: (special: string) => void | Promise<void>
  /**
   * Called at a flush boundary after preceding literals finish and before later tokens run.
   */
  onFlush?: () => void | Promise<void>
  /**
   * Called when parsing ends with the full accumulated text.
   * Useful for final processing like categorization or filtering.
   */
  onEnd?: (fullText: string) => void | Promise<void>
  /**
   * The minimum length of text required to emit a literal part.
   * Useful for avoiding emitting literal parts too fast.
   */
  minLiteralEmitLength?: number
}) {
  let fullText = ''
  const { stream, write, close } = createPushStream<string | MarkerFlush>()

  const markerStream = createLlmMarkerStream(stream, { minLiteralEmitLength: options.minLiteralEmitLength })

  const processing = readStream(markerStream, async (token) => {
    if (token.type === 'literal') {
      await options.onLiteral?.(token.value)
    }
    else if (token.type === 'special') {
      await options.onSpecial?.(token.value)
    }
    else {
      await options.onFlush?.()
      token.flush.settle()
    }
  })

  return {
    /**
     * Consumes a chunk of text from the stream.
     *
     * @param textPart The chunk of text to consume.
     */
    async consume(textPart: string) {
      fullText += textPart
      write(textPart)
    },

    /**
     * Emits the text that the parser holds back to find a marker, and waits until every literal before this call is handled.
     *
     * Use when the text of a model step ends, for example at a tool call, so the call lands after that text.
     * After `end()`, it settles with the end of parsing.
     */
    flush() {
      return Promise.race([new Promise<void>(settle => write({ settle })), processing])
    },

    /**
     * Finalizes the parsing process.
     * Any remaining content in the buffer is flushed as a final literal part.
     */
    async end() {
      close()
      await processing
      await options.onEnd?.(fullText)
    },
  }
}

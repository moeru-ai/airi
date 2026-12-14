import { ApiError, createBadRequestError } from '@proj-airi/backend-shared/http'
import { array, integer, literal, minValue, number, object, optional, pipe, record, safeParse, string, unknown } from 'valibot'

const gatewayRequestBodySchema = record(string(), unknown())
const positiveIntegerSchema = pipe(number(), integer(), minValue(1))
const stringValueSchema = string()
const unknownArraySchema = array(unknown())
const mediaUrlObjectSchema = object({ url: string() })
const inputAudioPartSchema = object({
  type: literal('input_audio'),
  input_audio: object({
    data: string(),
    format: optional(string()),
  }),
})
const fileContentPartSchema = object({
  type: literal('file'),
  file: object({
    file_data: optional(string()),
    filename: optional(string()),
    file_id: optional(string()),
  }),
})
const inputFilePartSchema = object({
  type: literal('input_file'),
  file_data: optional(string()),
  file_url: optional(string()),
  filename: optional(string()),
})

/**
 * Maximum total text characters allowed across messages/input/instructions
 * (excluding inline `data:` media payloads, which are bounded by the HTTP body limit).
 * Legitimate production P99 is ~100K chars (~25K tokens); 600K chars (~150K tokens)
 * leaves generous headroom while blocking 630K–1M token abuse.
 */
export const MAX_GENERATION_INPUT_TEXT_CHARS = 600_000

/**
 * Upper bound for requested output tokens (`max_tokens`, `max_completion_tokens`, `max_output_tokens`).
 * Legitimate production max is ~4.5K tokens; 16,384 leaves >3.5x headroom while blocking
 * extreme output-amplification payloads (e.g., 40K–943K).
 */
export const MAX_GENERATION_OUTPUT_TOKENS = 16_384

/**
 * Provider-specific routing and extension parameters (such as OpenRouter model
 * fallback arrays, provider routing overrides, web/file plugins, and image
 * generation directives) that must never be controlled by end-user clients.
 */
export const DISALLOWED_GATEWAY_ROUTING_KEYS: ReadonlySet<string> = new Set([
  'models',
  'provider',
  'route',
  'plugins',
  'transforms',
  'modalities',
  'image_config',
  'fallbacks',
  'fallback',
  'extra_body',
  'web_search_options',
  'prediction',
  'audio',
])

const CHAT_COMPLETIONS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'n',
  'stop',
  'max_tokens',
  'max_completion_tokens',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'seed',
  'response_format',
  'reasoning_effort',
  'reasoning',
  'verbosity',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'functions',
  'function_call',
  'capture_tool_errors',
])

const RESPONSES_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'model',
  'input',
  'instructions',
  'stream',
  'store',
  'include',
  'text',
  'truncation',
  'temperature',
  'top_p',
  'max_output_tokens',
  'reasoning',
  'service_tier',
  'metadata',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'max_tool_calls',
])

const MEDIA_URL_KEYS: ReadonlySet<string> = new Set([
  'image_url',
  'video_url',
  'audio_url',
  'file_url',
])

export type GatewaySecurityProtocol = 'chat-completions' | 'responses'

export type GatewaySecurityBlockReason
  = | 'disallowed_parameters'
    | 'disallowed_media_url'
    | 'input_too_large'
    | 'invalid_output_limit'
    | 'concurrency_limit'
    | 'stripped_unknown_parameters'

export type GatewaySecurityEventHandler = (reason: GatewaySecurityBlockReason, protocol: GatewaySecurityProtocol) => void

export interface GatewaySecurityLogger {
  withFields: (fields: Record<string, unknown>) => {
    warn: (message: string) => void
  }
}

export interface GatewaySecurityOptions {
  userId?: string
  logger?: GatewaySecurityLogger
  onSecurityEvent?: GatewaySecurityEventHandler
}

export interface SanitizedRequestResult {
  body: Record<string, unknown>
  inputTextChars: number
  strippedUnknownKeys: string[]
}

function isDataUri(value: string): boolean {
  return value.startsWith('data:')
}

function isPrivateOrLocalIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && b === 168)
    return true
  if (a === 198 && (b === 18 || b === 19))
    return true
  if (a >= 224)
    return true
  return false
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4)
    return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null
    const value = Number(part)
    if (value < 0 || value > 255)
      return null
    nums.push(value)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isDisallowedHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host)
    return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true

  const ipv4 = parseIpv4(host)
  if (ipv4)
    return isPrivateOrLocalIpv4(ipv4)

  // IPv6 checks (Node URL normalizes bracketed IPv6 and IPv4-mapped forms like `::ffff:7f00:1`).
  if (host.includes(':')) {
    if (host === '::' || host === '::1')
      return true
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16)
      const lo = Number.parseInt(mappedHex[2], 16)
      return isPrivateOrLocalIpv4([(hi >> 8) & 0xFF, hi & 0xFF, (lo >> 8) & 0xFF, lo & 0xFF])
    }
    const mappedDotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mappedDotted) {
      const mappedV4 = parseIpv4(mappedDotted[1])
      return mappedV4 ? isPrivateOrLocalIpv4(mappedV4) : true
    }
    // Unique local (fc00::/7 -> fc.. / fd..) and link-local (fe80::/10 -> fe80..febf) and multicast (ff..)
    if (/^(?:f[cd]|fe[89ab]|ff)/.test(host))
      return true
  }

  return false
}

/** Validates a single media URL field against non-public / SSRF targets while preserving `data:` URIs. */
export function validateMediaUrl(rawUrl: string): void {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || isDataUri(trimmed))
    return

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw createBadRequestError('Media URL must be a valid public HTTP(S) URL or data URI', 'DISALLOWED_MEDIA_URL')
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw createBadRequestError('Media URL protocol is not allowed', 'DISALLOWED_MEDIA_URL')

  if (parsed.username || parsed.password)
    throw createBadRequestError('Media URL must not contain credentials', 'DISALLOWED_MEDIA_URL')

  if (isDisallowedHostname(parsed.hostname))
    throw createBadRequestError('Media URL cannot target private or local network addresses', 'DISALLOWED_MEDIA_URL')
}

function inspectContentTree(root: unknown, maxTextChars: number): number {
  let textChars = 0
  const pending: unknown[] = [root]
  const seen = new WeakSet<object>()

  while (pending.length > 0) {
    const current = pending.pop()
    const parsedString = safeParse(stringValueSchema, current)
    if (parsedString.success) {
      textChars += parsedString.output.length
      if (textChars > maxTextChars) {
        throw createBadRequestError(
          `Generation input exceeds maximum text length of ${maxTextChars} characters`,
          'INPUT_TOO_LARGE',
          { maxTextChars },
        )
      }
      continue
    }

    const parsedArray = safeParse(unknownArraySchema, current)
    if (parsedArray.success) {
      if (seen.has(parsedArray.output))
        continue
      seen.add(parsedArray.output)
      for (const item of parsedArray.output)
        pending.push(item)
      continue
    }

    const parsedRecord = safeParse(gatewayRequestBodySchema, current)
    if (!parsedRecord.success || seen.has(parsedRecord.output))
      continue
    seen.add(parsedRecord.output)

    // Exempt encoded binary payloads inside recognized audio/file content parts
    // (still bounded by the HTTP inference body limit) without exempting text.
    const parsedAudioPart = safeParse(inputAudioPartSchema, parsedRecord.output)
    if (parsedAudioPart.success) {
      for (const [key, value] of Object.entries(parsedRecord.output)) {
        if (key === 'input_audio') {
          if (parsedAudioPart.output.input_audio.format !== undefined)
            pending.push(parsedAudioPart.output.input_audio.format)
          continue
        }
        pending.push(value)
      }
      continue
    }

    const parsedFilePart = safeParse(fileContentPartSchema, parsedRecord.output)
    if (parsedFilePart.success) {
      for (const [key, value] of Object.entries(parsedRecord.output)) {
        if (key === 'file') {
          if (parsedFilePart.output.file.filename !== undefined)
            pending.push(parsedFilePart.output.file.filename)
          if (parsedFilePart.output.file.file_id !== undefined)
            pending.push(parsedFilePart.output.file.file_id)
          continue
        }
        pending.push(value)
      }
      continue
    }

    const parsedInputFilePart = safeParse(inputFilePartSchema, parsedRecord.output)
    if (parsedInputFilePart.success) {
      for (const [key, value] of Object.entries(parsedRecord.output)) {
        if (key === 'file_data')
          continue
        if (key === 'file_url' && parsedInputFilePart.output.file_url !== undefined) {
          validateMediaUrl(parsedInputFilePart.output.file_url)
          continue
        }
        pending.push(value)
      }
      continue
    }

    for (const [key, value] of Object.entries(parsedRecord.output)) {
      if (MEDIA_URL_KEYS.has(key)) {
        const directUrl = safeParse(stringValueSchema, value)
        if (directUrl.success) {
          validateMediaUrl(directUrl.output)
          continue
        }
        const nestedUrl = safeParse(mediaUrlObjectSchema, value)
        if (nestedUrl.success) {
          validateMediaUrl(nestedUrl.output.url)
          continue
        }
      }
      pending.push(value)
    }
  }

  return textChars
}

function sanitizeMaxOutputField(body: Record<string, unknown>, fieldName: string): void {
  const value = body[fieldName]
  if (value === undefined || value === null)
    return
  const parsed = safeParse(positiveIntegerSchema, value)
  if (!parsed.success) {
    throw createBadRequestError(`${fieldName} must be a positive integer`, 'INVALID_GENERATION_REQUEST', { field: fieldName })
  }
  if (parsed.output > MAX_GENERATION_OUTPUT_TOKENS)
    body[fieldName] = MAX_GENERATION_OUTPUT_TOKENS
}

const SECURITY_ERROR_REASON_BY_CODE: Readonly<Record<string, GatewaySecurityBlockReason>> = {
  DISALLOWED_MEDIA_URL: 'disallowed_media_url',
  INPUT_TOO_LARGE: 'input_too_large',
  INVALID_GENERATION_REQUEST: 'invalid_output_limit',
}

function sanitizeGatewayBody(input: {
  rawBody: Record<string, unknown>
  allowedKeys: ReadonlySet<string>
  protocol: GatewaySecurityProtocol
  contentRoots: unknown[]
  outputTokenFields: string[]
  defaultOutputTokenField: string
  userId?: string
  logger?: GatewaySecurityLogger
  onSecurityEvent?: GatewaySecurityEventHandler
}): SanitizedRequestResult {
  const disallowedKeys = Object.keys(input.rawBody).filter(key => DISALLOWED_GATEWAY_ROUTING_KEYS.has(key))
  if (disallowedKeys.length > 0) {
    input.onSecurityEvent?.('disallowed_parameters', input.protocol)
    input.logger?.withFields({
      userId: input.userId,
      protocol: input.protocol,
      disallowedKeys,
    }).warn('Blocked disallowed gateway routing or provider extension parameters')
    throw createBadRequestError(
      `Disallowed gateway parameters: ${disallowedKeys.join(', ')}`,
      'DISALLOWED_GATEWAY_PARAMETERS',
      { keys: disallowedKeys },
    )
  }

  const sanitized: Record<string, unknown> = {}
  const strippedUnknownKeys: string[] = []
  for (const [key, value] of Object.entries(input.rawBody)) {
    if (input.allowedKeys.has(key))
      sanitized[key] = value
    else
      strippedUnknownKeys.push(key)
  }

  if (strippedUnknownKeys.length > 0) {
    input.onSecurityEvent?.('stripped_unknown_parameters', input.protocol)
    input.logger?.withFields({
      userId: input.userId,
      protocol: input.protocol,
      strippedUnknownKeys,
    }).warn('Stripped unsupported top-level gateway request parameters')
  }

  try {
    let hasExplicitOutputLimit = false
    for (const field of input.outputTokenFields) {
      sanitizeMaxOutputField(sanitized, field)
      if (sanitized[field] !== undefined && sanitized[field] !== null)
        hasExplicitOutputLimit = true
    }
    if (!hasExplicitOutputLimit)
      sanitized[input.defaultOutputTokenField] = MAX_GENERATION_OUTPUT_TOKENS

    let inputTextChars = 0
    for (const root of input.contentRoots) {
      if (root !== undefined && root !== null) {
        inputTextChars += inspectContentTree(root, MAX_GENERATION_INPUT_TEXT_CHARS - inputTextChars)
      }
    }

    return {
      body: sanitized,
      inputTextChars,
      strippedUnknownKeys,
    }
  }
  catch (err) {
    if (err instanceof ApiError) {
      const reason = SECURITY_ERROR_REASON_BY_CODE[err.errorCode]
      if (reason) {
        input.onSecurityEvent?.(reason, input.protocol)
        input.logger?.withFields({
          userId: input.userId,
          protocol: input.protocol,
          reason,
          errorCode: err.errorCode,
        }).warn('Blocked generation request by gateway security policy')
      }
    }
    throw err
  }
}

/** Validates and allowlist-filters a Chat Completions request body before routing upstream. */
export function sanitizeChatCompletionsBody(
  rawBody: unknown,
  options?: GatewaySecurityOptions,
): SanitizedRequestResult {
  const parsed = safeParse(gatewayRequestBodySchema, rawBody)
  if (!parsed.success)
    throw createBadRequestError('Chat Completions request body must be a JSON object', 'INVALID_CHAT_REQUEST')

  return sanitizeGatewayBody({
    rawBody: parsed.output,
    allowedKeys: CHAT_COMPLETIONS_ALLOWED_KEYS,
    protocol: 'chat-completions',
    contentRoots: [parsed.output.messages, parsed.output.tools],
    outputTokenFields: ['max_tokens', 'max_completion_tokens'],
    defaultOutputTokenField: 'max_tokens',
    userId: options?.userId,
    logger: options?.logger,
    onSecurityEvent: options?.onSecurityEvent,
  })
}

/** Validates and allowlist-filters a Responses request body before routing upstream. */
export function sanitizeResponsesBody(
  rawBody: unknown,
  options?: GatewaySecurityOptions,
): SanitizedRequestResult {
  const parsed = safeParse(gatewayRequestBodySchema, rawBody)
  if (!parsed.success)
    throw createBadRequestError('Responses request body must be a JSON object', 'INVALID_RESPONSES_REQUEST')

  return sanitizeGatewayBody({
    rawBody: parsed.output,
    allowedKeys: RESPONSES_ALLOWED_KEYS,
    protocol: 'responses',
    contentRoots: [parsed.output.input, parsed.output.instructions, parsed.output.tools],
    outputTokenFields: ['max_output_tokens'],
    defaultOutputTokenField: 'max_output_tokens',
    userId: options?.userId,
    logger: options?.logger,
    onSecurityEvent: options?.onSecurityEvent,
  })
}

/**
 * Defense-in-depth helper for upstream LLM adapters: guarantees routing/provider
 * override keys cannot leak upstream even if `llmRouter.route()` is called directly.
 */
export function stripDisallowedUpstreamFields(body: Record<string, unknown>): Record<string, unknown> {
  let hasDisallowed = false
  for (const key of Object.keys(body)) {
    if (DISALLOWED_GATEWAY_ROUTING_KEYS.has(key)) {
      hasDisallowed = true
      break
    }
  }
  if (!hasDisallowed)
    return body

  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (!DISALLOWED_GATEWAY_ROUTING_KEYS.has(key))
      cleaned[key] = value
  }
  return cleaned
}

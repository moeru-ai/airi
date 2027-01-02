import type { NewMessagesPayload, PullMessagesRequest, PullMessagesResponse, SendMessagesRequest, SendMessagesResponse } from './chat'
import type { SyncChangesEvent } from './sync'

import { defineInvokeEventa, defineOutboundEventa } from '@moeru/eventa'

import * as v from 'valibot'

export * from './account-ids'
export * from './card-fields'
export type {
  CreateAttachmentRequest,
  CreateAttachmentResponse,
  DownloadAttachmentResponse,
  ImageThumbnail,
  MessageRole,
  NewMessagesPayload,
  PullMessagesRequest,
  PullMessagesResponse,
  SendMessagesRequest,
  SendMessagesResponse,
  WireAttachment,
  WireMessage,
} from './chat'
export {
  ChatImageMimeTypeSchema,
  CreateAttachmentRequestSchema,
  CreateAttachmentResponseSchema,
  DownloadAttachmentResponseSchema,
  ImageThumbnailSchema,
  MediaIdsSchema,
  NewMessagesPayloadSchema,
  parsePullMessagesRequest,
  parseSendMessagesRequest,
  PullMessagesRequestSchema,
  SendMessagesRequestSchema,
  WireAttachmentSchema,
} from './chat'
export * from './market-source'

export * from './market-source'
export * from './recipe-signatures'
export * from './sync'

export const AuthenticateRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
})

export type AuthenticateRequest = v.InferOutput<typeof AuthenticateRequestSchema>

export const AuthenticateResponseSchema = v.object({
  userId: v.pipe(v.string(), v.minLength(1)),
})

export type AuthenticateResponse = v.InferOutput<typeof AuthenticateResponseSchema>

/** Parses a `chat:authenticate` payload at the WebSocket boundary. */
export function parseAuthenticateRequest(request: unknown): AuthenticateRequest {
  return v.parse(AuthenticateRequestSchema, request)
}

/** Parses a `chat:authenticate` response at the WebSocket boundary. */
export function parseAuthenticateResponse(response: unknown): AuthenticateResponse {
  return v.parse(AuthenticateResponseSchema, response)
}

export const authenticate = defineInvokeEventa<AuthenticateResponse, AuthenticateRequest>('chat:authenticate')
export const sendMessages = defineInvokeEventa<SendMessagesResponse, SendMessagesRequest>('chat:send-messages')
export const pullMessages = defineInvokeEventa<PullMessagesResponse, PullMessagesRequest>('chat:pull-messages')
export const newMessages = defineOutboundEventa<NewMessagesPayload>('chat:new-messages')

/**
 * Asks the server to send `sync:changes` to this connection, and to stop `chat:new-messages` for it.
 * A client of the account change feed invokes it after each `chat:authenticate`.
 */
export const subscribeSync = defineInvokeEventa<{ subscribed: true }, Record<string, never>>('sync:subscribe')
/** Each write of the account, with its content. See `SyncChangesEventSchema`. */
export const syncChanges = defineOutboundEventa<SyncChangesEvent>('sync:changes')

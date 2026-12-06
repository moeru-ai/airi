import type { ChatSessionMeta } from '../../types/chat-session'
import type { ImportChatInput } from './import-requests'

import { errorMessageFrom } from '@moeru/std'

import * as v from 'valibot'

import { readJsonOrThrow, throwOnError } from './http-response'

const REMOTE_CHAT_TYPES = ['private', 'bot', 'group', 'channel'] as const

const RemoteChatSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  type: v.picklist(REMOTE_CHAT_TYPES),
  title: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
})

const ListedRemoteChatSchema = v.object({
  ...RemoteChatSchema.entries,
  members: v.array(v.object({
    memberType: v.picklist(['user', 'character', 'bot']),
    characterId: v.nullable(v.string()),
  })),
})

const ListChatsResponseSchema = v.object({
  chats: v.array(ListedRemoteChatSchema),
})

const ImportChatsResponseSchema = v.object({
  records: v.array(v.object({
    id: v.pipe(v.string(), v.minLength(1)),
    maxSeq: v.number(),
  })),
})

/** A chat as `POST /api/v1/chats` returns it. The response does not include the members. */
export type RemoteChat = v.InferOutput<typeof RemoteChatSchema>

/** A chat as `GET /api/v1/chats` returns it, with the members that tell which character the chat belongs to. */
export type ListedRemoteChat = v.InferOutput<typeof ListedRemoteChatSchema>

export interface CreateRemoteChatInput {
  id?: string
  type?: 'private' | 'bot' | 'group' | 'channel'
  title?: string
  members?: Array<{
    type: 'user' | 'character' | 'bot'
    userId?: string
    characterId?: string
  }>
}

export interface CreateCloudChatMapperOptions {
  /** Base server URL, e.g. `https://api.airi.build`. */
  serverUrl: string
  /**
   * Fetch implementation. Production callers MUST pass `authedFetch` from
   * `libs/auth-fetch` so 401 responses trigger the single-flight token
   * refresh + retry — matching every other REST surface in stage-ui.
   * The default is the bare `globalThis.fetch` so tests in non-DOM
   * environments (Node) don't pull `auth-fetch` (which transitively reads
   * `window.location`).
   *
   * The third argument carries the response timeout of one call. `authedFetch`
   * has its own timeout for each response, which is shorter than the timeout
   * of an import request, so the import passes its own value there. The
   * global `fetch` ignores the argument.
   *
   * @default globalThis.fetch
   */
  fetch?: (input: RequestInfo | URL, init?: RequestInit, options?: { responseTimeoutMs?: number }) => Promise<Response>
  /**
   * Per-request timeout in ms. A hung `listChats` would otherwise hold the
   * reconcile reentrance guard forever (`cloudReconcileTask` never settles).
   *
   * @default 10_000
   */
  requestTimeoutMs?: number
}

export interface CloudChatMapper {
  /** GET /api/v1/chats — returns the full list for the current user. */
  listChats: () => Promise<ListedRemoteChat[]>
  /**
   * POST /api/v1/chats — server may auto-generate id if not provided. A
   * 409 Conflict (id already exists) is treated as an idempotent claim and
   * the existing remote chat is returned.
   */
  createChat: (input: CreateRemoteChatInput) => Promise<RemoteChat>
  /** PATCH /api/v1/chats/:id - updates the chat title. */
  updateChat: (chatId: string, updates: { title: string }) => Promise<RemoteChat>
  /**
   * DELETE /api/v1/chats/:id — server soft-deletes the chat. Other devices
   * stop seeing it on next `listChats`; live ones won't get a push event in
   * v1 (no chat:deleted broadcast yet) but their local mapping persists
   * harmlessly until the user manually closes that session.
   */
  deleteChat: (chatId: string) => Promise<void>
  /**
   * POST /api/v1/chats/import — writes chats from another AI app with their messages and their original times.
   * One call is one request: split a large import with `splitImportRequests` first. A retry is safe, because the
   * server adds only the messages that it does not have. Resolves to the highest `seq` of each chat.
   */
  importChats: (chats: ImportChatInput[]) => Promise<Array<{ id: string, maxSeq: number }>>
}

/**
 * Build a thin REST client over `/api/v1/chats` for cloud reconcile use cases.
 *
 * Use when:
 * - The session store needs to mirror local sessions to the server `chats`
 *   table (initial reconcile, creating cloud chats for new local sessions).
 *
 * Expects:
 * - Auth is handled by `authedFetch` (the default `fetch` implementation),
 *   which reads `getAuthToken()` directly and refreshes on 401. 401 responses
 *   that survive the refresh cycle surface as `Error('HTTP 401: ...')`.
 *
 * Returns:
 * - A handle exposing `listChats`, `createChat` (with idempotent 409
 *   handling), `updateChat`, and `deleteChat`. All throw on non-2xx outside
 *   the documented idempotency window.
 */
export function createCloudChatMapper(options: CreateCloudChatMapperOptions): CloudChatMapper {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000

  function endpoint(path: string): string {
    const url = new URL(options.serverUrl)
    url.pathname = url.pathname.replace(/\/+$/, '') + path
    return url.toString()
  }

  function jsonHeaders(): Record<string, string> {
    // authedFetch attaches `Authorization`; we only need to declare the body
    // content type for write methods.
    return { 'Content-Type': 'application/json' }
  }

  function timeoutSignal(): AbortSignal {
    // AbortSignal.timeout is in Node 17.3+ and every modern browser the
    // project targets (see Vue 3 / Vite baseline). No polyfill needed.
    return AbortSignal.timeout(requestTimeoutMs)
  }

  return {
    async listChats() {
      const res = await fetchImpl(endpoint('/api/v1/chats'), {
        method: 'GET',
        signal: timeoutSignal(),
      })
      const body = await readJsonOrThrow(res, ListChatsResponseSchema)
      return body.chats
    },
    async createChat(input) {
      const res = await fetchImpl(endpoint('/api/v1/chats'), {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(input),
        signal: timeoutSignal(),
      })
      // 409 is treated as a successful claim: a previous attempt landed on
      // the server but its response was lost in transit, so the retry should
      // not error out and it should not double-create. Re-fetch the existing
      // record so the caller still gets a `RemoteChat` shape back.
      if (res.status === 409 && input.id) {
        const allRes = await fetchImpl(endpoint('/api/v1/chats'), {
          method: 'GET',
          signal: timeoutSignal(),
        })
        const all = await readJsonOrThrow(allRes, ListChatsResponseSchema)
        const found = all.chats.find(chat => chat.id === input.id)
        if (found)
          return found
        // 409 with no matching record → server inconsistency; surface the
        // original error rather than pretending it succeeded.
      }
      return await readJsonOrThrow(res, RemoteChatSchema)
    },
    async updateChat(chatId, updates) {
      const res = await fetchImpl(endpoint(`/api/v1/chats/${encodeURIComponent(chatId)}`), {
        method: 'PATCH',
        headers: jsonHeaders(),
        body: JSON.stringify(updates),
        signal: timeoutSignal(),
      })
      return await readJsonOrThrow(res, RemoteChatSchema)
    },
    async deleteChat(chatId) {
      const res = await fetchImpl(endpoint(`/api/v1/chats/${encodeURIComponent(chatId)}`), {
        method: 'DELETE',
        signal: timeoutSignal(),
      })
      await throwOnError(res)
    },
    async importChats(chats) {
      // One request writes up to 5000 messages in one transaction, so it gets more time than a single chat call.
      const importTimeoutMs = requestTimeoutMs * 6
      const res = await fetchImpl(endpoint('/api/v1/chats/import'), {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ chats }),
        signal: AbortSignal.timeout(importTimeoutMs),
      }, { responseTimeoutMs: importTimeoutMs })
      return (await readJsonOrThrow(res, ImportChatsResponseSchema)).records
    },
  }
}

/**
 * Result of a reconcile decision over local sessions and remote chats.
 *
 * Outcomes per session:
 * - `claim`: local session has no `cloudChatId`, but a remote chat with the
 *   same id (we adopted that convention when creating sessions before) or
 *   matching membership exists; bind to it.
 * - `create`: local session has no `cloudChatId` and no remote match; need to
 *   POST `/api/v1/chats` to mint a chat for it.
 * - `adopt`: remote chat exists with no local session at all; need to create
 *   a local session shell so future `pullMessages` can populate it.
 * - `reassign`: local session and remote chat are the same chat, but the
 *   local session is under another character than the remote chat.
 */
export interface ReconcilePlan {
  claim: Array<{ sessionId: string, cloudChatId: string }>
  create: Array<{ sessionId: string, characterId: string, title?: string }>
  adopt: ListedRemoteChat[]
  reassign: Array<{ sessionId: string, characterId: string }>
}

/**
 * Returns the character that a remote chat belongs to.
 *
 * Every chat that this client creates has one character member. The result is
 * `undefined` for a chat with no character member or with many, because a
 * local session holds one character.
 */
export function characterIdOfRemoteChat(chat: ListedRemoteChat): string | undefined {
  const characterIds = chat.members.flatMap(member => member.memberType === 'character' && member.characterId ? [member.characterId] : [])
  return characterIds.length === 1 ? characterIds[0] : undefined
}

/**
 * Pure reconcile decision over local sessions and remote chats.
 *
 * Use when:
 * - Login completes and the session-store wants a single deterministic plan
 *   instead of interleaving REST calls with mutations.
 *
 * Expects:
 * - `localSessions` is the full list of meta records owned by the current
 *   user. Sessions whose `userId` is `'local'` (anonymous) MUST be filtered
 *   out by the caller before reconcile — they are not cloud-eligible.
 *
 * Returns:
 * - A plan of four lists. The caller applies them in any order; `create`
 *   actions need the network, the other lists are pure store mutations.
 */
export function reconcileLocalAndRemote(
  localSessions: ChatSessionMeta[],
  remoteChats: ListedRemoteChat[],
): ReconcilePlan {
  const remoteById = new Map<string, ListedRemoteChat>()
  for (const chat of remoteChats)
    remoteById.set(chat.id, chat)

  const localByCloudId = new Map<string, ChatSessionMeta>()
  for (const meta of localSessions) {
    if (meta.cloudChatId)
      localByCloudId.set(meta.cloudChatId, meta)
  }

  const claim: ReconcilePlan['claim'] = []
  const create: ReconcilePlan['create'] = []
  const claimedRemoteIds = new Set<string>()

  for (const meta of localSessions) {
    if (meta.cloudChatId) {
      // Already mapped; nothing to do unless the remote chat disappeared.
      // We keep the mapping anyway so messages do not lose their place.
      continue
    }

    // Convention from session creation: local sessionId is a nanoid the
    // server is willing to accept verbatim as the chat id when the local
    // session was created post-login. If a remote chat with the same id
    // exists we adopt it instead of double-creating.
    const remote = remoteById.get(meta.sessionId)
    if (remote) {
      claim.push({ sessionId: meta.sessionId, cloudChatId: remote.id })
      claimedRemoteIds.add(remote.id)
      continue
    }

    const title = meta.cloudTitlePending ?? meta.title
    create.push({
      sessionId: meta.sessionId,
      characterId: meta.characterId,
      ...(title !== undefined ? { title } : {}),
    })
  }

  const adopt: ListedRemoteChat[] = []
  for (const chat of remoteChats) {
    if (localByCloudId.has(chat.id))
      continue
    if (claimedRemoteIds.has(chat.id))
      continue
    adopt.push(chat)
  }

  // The character of a chat does not change after the chat exists, so a
  // difference means that an earlier version put a received chat under
  // `default`. The server holds the character that the creating device sent.
  const reassign: ReconcilePlan['reassign'] = []
  for (const meta of localSessions) {
    const remote = remoteById.get(meta.cloudChatId ?? meta.sessionId)
    const characterId = remote && characterIdOfRemoteChat(remote)
    if (characterId && characterId !== meta.characterId)
      reassign.push({ sessionId: meta.sessionId, characterId })
  }

  return { claim, create, adopt, reassign }
}

/**
 * Run `createChat` for every entry in the plan in parallel, collecting
 * successes and failures. Failures do not abort the run — the caller decides
 * whether to retry next time.
 *
 * Use when:
 * - Applying a `ReconcilePlan.create` list against the network. The v1
 *   workload (a few sessions queued from offline use) is small enough that
 *   `Promise.all` is fine; a hand-rolled bounded pool would be premature.
 *
 * Expects:
 * - `mapper.createChat` handles its own 409-as-claim idempotency, so this
 *   function can treat each result as either success or terminal failure.
 *
 * Returns:
 * - One result entry per input action, in input order. Each entry has either
 *   `cloudChatId` (success) or `error` (failure with message). Never both.
 */
export async function applyCreateActions(
  mapper: CloudChatMapper,
  actions: ReconcilePlan['create'],
): Promise<Array<{ sessionId: string, cloudChatId?: string, remoteTitle?: string | null, error?: string }>> {
  return await Promise.all(actions.map(async (action) => {
    try {
      const remote = await mapper.createChat({
        // Reuse local sessionId as cloud chat id so subsequent reconciles
        // can claim instead of create — even if a different device beats
        // us to the punch.
        id: action.sessionId,
        type: 'bot',
        ...(action.title !== undefined ? { title: action.title } : {}),
        members: [{ type: 'character', characterId: action.characterId }],
      })
      return {
        sessionId: action.sessionId,
        cloudChatId: remote.id,
        ...(action.title !== undefined ? { remoteTitle: remote.title } : {}),
      }
    }
    catch (err) {
      return { sessionId: action.sessionId, error: errorMessageFrom(err) ?? 'unknown' }
    }
  }))
}

import type { MessageRole, NewMessagesPayload } from '@proj-airi/server-sdk-shared'
import type {} from 'pinia-plugin-synced'

import type { ChatSendOutboxEntry, MemoryRedaction } from '../../database/repos/chat-sessions.repo'
import type { ChatWsClient, CloudChatMapper } from '../../libs/chat-sync'
import type { ChatSessionChange, ChatSyncHost } from '../../libs/chat-sync/sync-kind'
import type { TaskContextOwner } from '../../libs/task-context-storage'
import type { ChatHistoryItem } from '../../types/chat'
import type { ChatSessionImportOrigin, ChatSessionMeta, ChatSessionRecord, ChatSessionsExport, ChatSessionsIndex, ChatSessionTask, StoredVoiceInterruption } from '../../types/chat-session'
import type { MemoryErasureCommit } from '../../types/memory'

import { errorMessageFrom } from '@moeru/std'
import { PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'
import { cloneDeep, isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia, storeToRefs } from 'pinia'
import { computed, ref, toRaw, watch } from 'vue'

import { accountSyncRepo } from '../../database/repos/account-sync.repo'
import { chatSessionsRepo } from '../../database/repos/chat-sessions.repo'
import { authedFetch } from '../../libs/auth-fetch'
import { chatAssetIdsOf, inlineChatAssets } from '../../libs/chat-assets'
import {
  applyCreateActions,
  characterIdOfRemoteChat,
  createChatWsClient,
  createCloudChatMapper,
  extractMessageText,
  isCloudSyncableMessage,
  mergeCloudMessagesIntoLocal,
  reconcileLocalAndRemote,
  wireMessageToLocal,
} from '../../libs/chat-sync'
import { downloadCloudMessageAttachments, imageAttachmentRefsOf, uploadCloudAttachment } from '../../libs/chat-sync/attachments'
import { cloudImageThumbnails } from '../../libs/chat-sync/image-thumbnail'
import { ACCOUNT_SYNC_FLAG } from '../../libs/feature-flags'
import { captureAnalyticsEvent } from '../../libs/product-signals'
import { SERVER_URL } from '../../libs/server'
import { taskContextOwner } from '../../libs/task-context-storage'
import { useAuthStore } from '../auth'
import { useWindowCharacterStore } from '../character/window-character'
import { useFeatureFlagsStore } from '../feature-flags'
import { useAiriCardStore } from '../modules/airi-card'
import { useProfilesStore } from '../profiles'
import { useSyncPreferencesStore } from '../sync-preferences'
import { staysLocal, staysOnDevice } from './session-locality'
import { characterMembersOfMeta } from './session-members'
import { mergeLoadedSessionMessages } from './session-message-merge'
import { summarizeSessionMessages } from './session-summary'

/**
 * Roles that are eligible to push to the cloud. Wire schema accepts more,
 *  but our v1 contract only round-trips authored turns.
 */
type CloudSyncableRole = Extract<MessageRole, 'user' | 'assistant'>

/** Payload shape consumed by `mergeCloudMessagesIntoSession`. */
interface CloudMergePayload {
  messages: NewMessagesPayload['messages']
  toSeq?: number
}

/** Identifies one message that must be removed from a session. */
export interface DeleteChatMessagePayload {
  index?: number
  messageId?: string
  sessionId: string
}

/** Local history for a memory preview. The owner can search without opening any of these sessions. */
export interface MemoryMessageSession {
  sessionId: string
  persona: string
  task: boolean
  messages: ChatHistoryItem[]
}

/**
 * Max retry attempts before an outbox entry is treated as terminally failed.
 * Failed entries stay in IDB so the user can see them in `outboxPendingCount`
 * and so a future schema migration / manual replay can recover them.
 */
const OUTBOX_MAX_ATTEMPTS = 5
const cloudAttachmentOptions = { apiFetch: authedFetch, serverUrl: SERVER_URL }

const useChatSessionSelectionStore = defineStore('chat-session-selection', () => {
  const activeSessionId = ref('')

  return { activeSessionId }
})

export const useChatSessionStore = defineStore('chat-session', () => {
  // A watcher or an await runs outside the setup of this store. The active
  // Pinia can then be another one, so keep the Pinia that owns this store.
  const pinia = getActivePinia()
  const authStore = useAuthStore()
  const profilesStore = useProfilesStore()
  const { userId, token: authToken, authMode, isAuthenticated } = storeToRefs(authStore)
  const syncPreferences = useSyncPreferencesStore()
  /** Chats sync only while this switch is on. While it is off, the outbox and the tombstones keep the changes for a later sync. */
  const chatSyncEnabled = computed(() => syncPreferences.isEnabled('characters'))
  const featureFlags = useFeatureFlagsStore()
  /**
   * With the account sync, `stores/account-sync.ts` exchanges the chats through `accountSyncHost`, and this store
   * opens no socket and sends nothing. See `docs/ai/adr/2026-12-06-account-sync.md`.
   */
  const accountSyncEnabled = computed(() => featureFlags.isEnabled(ACCOUNT_SYNC_FLAG.key))
  /** Whether a save of this session is a change that the account sync must send. */
  function marksForAccountSync(meta: ChatSessionMeta) {
    return accountSyncEnabled.value && !staysOnDevice(meta)
  }
  const cards = useAiriCardStore()
  const windowCharacter = useWindowCharacterStore()
  const { activeCardId } = storeToRefs(cards)

  const chatSessionSelection = useChatSessionSelectionStore()
  // The selected conversation belongs to one window. Expose it through the
  // existing chat-session API as a computed property so synchronized session
  // data never makes another window navigate to the same conversation.
  const activeSessionId = computed({
    get: () => chatSessionSelection.activeSessionId,
    set: value => chatSessionSelection.activeSessionId = value,
  })
  const sessionMessages = ref<Record<string, ChatHistoryItem[]>>({})
  const sessionMetas = ref<Record<string, ChatSessionMeta>>({})
  const sessionGenerations = ref<Record<string, number>>({})
  /** Canonical session index replicated so each window can derive its local selection. */
  const index = ref<ChatSessionsIndex | null>(null)

  const ready = ref(false)
  const isReady = computed(() => ready.value)
  const initializing = ref(false)
  let initializePromise: Promise<void> | null = null
  const ensureActivePromises = new Map<string, Promise<string>>()
  const characterSessionRequests = new Map<string, Promise<string>>()
  // Bumped on teardown / reset so stale async hydrates cannot write back.
  let ensureActiveEpoch = 0

  let persistQueue = Promise.resolve()
  const loadedSessions = new Set<string>()
  const staleSessions = new Set<string>()
  const cloudHydratedSessions = new Set<string>()
  const loadingSessions = new Map<string, Promise<boolean>>()

  // Cloud sync state. The WS client is constructed lazily so anonymous
  // (`userId === 'local'`) users never open a socket. `cloudSyncReady` is a
  // UI-facing readiness flag (true after a successful reconcile); it does
  // NOT gate `pushMessageToCloud`, which writes to the outbox and lets
  // reconnect catch up — that way the very first message in a session does
  // not get dropped while reconcile completes.
  const cloudSyncReady = ref(false)
  const outboxPendingCount = ref(0)
  const tombstonePendingCount = ref(0)
  let wsClient: ChatWsClient | undefined
  let cloudMapper: CloudChatMapper | undefined
  let cloudReconcileTask: Promise<void> | undefined
  let pendingReconcile = false
  // Incremented on every teardown / user swap. Long-running reconcile IIFEs
  // capture the epoch at start and bail after every await once it changes,
  // so account-A mutations cannot land on account-B state after a sign-out.
  let reconcileEpoch = 0
  const cloudMergeTasks = new Map<string, Promise<void>>()
  const pendingCloudMessageIds = new Set<string>()
  const ownedCloudThumbnailIds = new Set<string>()
  // Single-flight guard for outbox drain so concurrent `reconcile end` +
  // `pushMessageToCloud post-enqueue` triggers don't double-send.
  let outboxDrainTask: Promise<void> | undefined
  let outboxDrainRequested = false
  // Redaction invalidates snapshots held by attachment uploads, outbox drains and authentication retries.
  let sendController = new AbortController()

  /** Local index scope within this profile's isolated database. Never changes on sign-out. */
  function getStorageScopeId() {
    return PROFILE_CHAT_SCOPE_ID
  }

  /** Verified signed-in cloud account allowed to sync with this window's boot profile, or null when offline/blocked. */
  /**
   * The account that this profile binds, or `null` for a profile without an account. The account sync keys its
   * deletion marks by it, so a deletion while the session is not verified still reaches the account later.
   */
  function getBoundAccountId(): string | null {
    return profilesStore.activeProfile.boundAccountId
  }

  function getCloudSyncAccountId(): string | null {
    const accountId = userId.value
    if (!accountId || accountId === 'local')
      return null
    if (!authStore.isSessionVerified)
      return null
    if (!profilesStore.canSyncAccount(accountId))
      return null
    return accountId
  }

  function getCurrentCharacterId() {
    return windowCharacter.windowCharacterId || activeCardId.value
  }

  /** The ids of the characters that are members of a session. See {@link characterMembersOfMeta}. */
  function characterMembersOf(sessionId: string) {
    return characterMembersOfMeta(sessionMetas.value[sessionId])
  }

  function getCloudMapper(): CloudChatMapper {
    if (!cloudMapper) {
      // authedFetch handles 401 → token-refresh → retry transparently, so
      // reconcile / DELETE survive expired tokens without bouncing through
      // a full WS reconnect cycle.
      cloudMapper = createCloudChatMapper({ serverUrl: SERVER_URL, fetch: authedFetch })
    }
    return cloudMapper
  }

  /**
   * Append a write task to the persist queue. Tasks always run sequentially
   * regardless of whether prior tasks rejected — but rejections propagate to
   * the awaiting caller AND are surfaced via console for debugging. The
   * previous `then(task, task)` form silently swallowed prior rejections by
   * running the next task as the rejection handler, which masked IDB
   * failures from the cloud-sync cursor tracking that depends on them.
   */
  function enqueuePersist<T>(task: () => Promise<T>): Promise<T> {
    const next = persistQueue.then(task)
    // Keep the queue alive after a rejection but log it so silent IDB
    // failures (quota, corruption) surface during dev.
    persistQueue = next.then(
      () => undefined,
      (err) => {
        console.warn('[chat-session] persist task failed:', errorMessageFrom(err))
      },
    )
    return next
  }

  function snapshotMessages(messages: ChatHistoryItem[]) {
    return cloneDeep(messages)
  }

  function ensureSessionMessageIds(sessionId: string) {
    const current = sessionMessages.value[sessionId] ?? []
    let changed = false
    const next = current.map((message) => {
      if (message.id)
        return message
      changed = true
      return {
        ...message,
        id: nanoid(),
      }
    })

    if (changed)
      sessionMessages.value[sessionId] = next

    return next
  }

  function ensureGeneration(sessionId: string) {
    if (sessionGenerations.value[sessionId] === undefined)
      sessionGenerations.value[sessionId] = 0
  }

  async function loadIndexForUser(currentUserId: string) {
    const stored = await chatSessionsRepo.getIndex(currentUserId)
    index.value = stored ?? {
      userId: currentUserId,
      characters: {},
    }
    // Hydrate `sessionMetas` from the index so consumers like the sessions
    // drawer can list every owned session without having to `loadSession`
    // each one (which would pull every messages payload from IndexedDB).
    // Existing entries win to preserve any in-memory mutations the store
    // performed before the index landed.
    if (index.value) {
      for (const character of Object.values(index.value.characters)) {
        for (const [sessionId, meta] of Object.entries(character.sessions)) {
          if (!sessionMetas.value[sessionId])
            sessionMetas.value[sessionId] = meta
        }
      }
    }
    void backfillSessionSummaries(index.value)
  }

  /**
   * Writes the summary of each session that has none, from its stored record.
   *
   * Sessions saved before the summary existed have none, and the conversation list shows only their time. The fill
   * keeps `updatedAt`, so the order of the list and the sync do not change. A session without a stored record keeps
   * no summary until its messages save.
   */
  async function backfillSessionSummaries(target: ChatSessionsIndex | null) {
    if (!target)
      return
    const missing = Object.values(target.characters)
      .flatMap(character => Object.values(character.sessions))
      .filter(meta => meta.summary === undefined)
    if (missing.length === 0)
      return

    await enqueuePersist(async () => {
      let changed = false
      for (const meta of missing) {
        const stored = await chatSessionsRepo.getSession(meta.sessionId)
        if (!stored)
          continue
        const summary = summarizeSessionMessages(stored.messages)
        const filled = { ...cloneDeep(toRaw(meta)), summary }
        target.characters[meta.characterId].sessions[meta.sessionId] = filled
        const current = sessionMetas.value[meta.sessionId]
        if (index.value === target && current && current.summary === undefined)
          sessionMetas.value[meta.sessionId] = { ...current, summary }
        await chatSessionsRepo.saveSession(meta.sessionId, { meta: filled, messages: stored.messages })
        changed = true
      }
      if (changed)
        await chatSessionsRepo.saveIndex(cloneDeep(target))
    })
  }

  function getCharacterIndex(characterId: string) {
    if (!index.value)
      return null
    return index.value.characters[characterId] ?? null
  }

  async function persistIndex() {
    // An account change replaces the index while the save waits in the queue, so the save keeps the index of the call.
    // The copy happens when the save runs. Thus it also has the changes of the saves that queued before it.
    const target = index.value
    await enqueuePersist(async () => {
      if (target)
        await chatSessionsRepo.saveIndex(cloneDeep(target))
    })
  }

  async function persistSession(sessionId: string) {
    await enqueuePersist(async () => {
      const meta = sessionMetas.value[sessionId]
      if (!meta)
        return

      const messages = snapshotMessages(ensureSessionMessageIds(sessionId))
        .filter(message => !message.id || !pendingCloudMessageIds.has(message.id))
      const now = Date.now()
      // Nested meta fields, such as the bindings, are reactive proxies. IndexedDB cannot clone them, so the record stores a plain copy.
      // The summary changes with the messages, so each save of the messages writes it.
      const updatedMeta = {
        ...cloneDeep(meta),
        summary: summarizeSessionMessages(messages),
        updatedAt: now,
        ...(marksForAccountSync(meta) ? { syncDirty: (meta.syncDirty ?? 0) + 1 } : {}),
      }

      sessionMetas.value[sessionId] = updatedMeta
      const characterIndex = index.value?.characters[meta.characterId]
      if (characterIndex)
        characterIndex.sessions[sessionId] = updatedMeta

      const record: ChatSessionRecord = {
        meta: updatedMeta,
        messages,
      }

      await chatSessionsRepo.saveSession(sessionId, record)

      if (index.value) {
        const snapshot = cloneDeep(index.value)
        await chatSessionsRepo.saveIndex(snapshot)
      }
    })
  }

  /** Persists metadata without loading message state into memory. */
  async function persistSessionMeta(sessionId: string) {
    await persistSessionMetas([sessionId])
  }

  /**
   * Persists the metadata of several sessions without loading their messages. Each record saves, then the index saves
   * once, so a batch action writes the index one time. A session that another window deleted is skipped.
   *
   * Like the index save, the save keeps the state of the account that called it, and it reads that state when it runs.
   */
  async function persistSessionMetas(sessionIds: string[]) {
    const metas = sessionMetas.value
    const target = index.value
    await enqueuePersist(async () => {
      const updatedAt = Date.now()
      let changed = false
      for (const sessionId of sessionIds) {
        const meta = metas[sessionId]
        if (!meta)
          continue

        const updatedMeta = { ...cloneDeep(meta), updatedAt, ...(marksForAccountSync(meta) ? { syncDirty: (meta.syncDirty ?? 0) + 1 } : {}) }
        metas[sessionId] = updatedMeta
        const characterIndex = target?.characters[meta.characterId]
        if (characterIndex)
          characterIndex.sessions[sessionId] = updatedMeta
        changed = true

        const stored = await chatSessionsRepo.getSession(sessionId)
        if (stored) {
          await chatSessionsRepo.saveSession(sessionId, {
            meta: updatedMeta,
            messages: stored.messages,
          })
        }
      }

      if (changed && target)
        await chatSessionsRepo.saveIndex(cloneDeep(target))
    })
  }

  function persistSessionMessages(sessionId: string) {
    return persistSession(sessionId)
  }

  function replaceSessionMessages(sessionId: string, next: ChatHistoryItem[], options?: { persist?: boolean }) {
    sessionMessages.value[sessionId] = next

    if (options?.persist !== false)
      void persistSession(sessionId)
  }

  function setSessionMessages(sessionId: string, next: ChatHistoryItem[]) {
    replaceSessionMessages(sessionId, next)
  }

  function appendSessionMessage(sessionId: string, message: ChatHistoryItem) {
    ensureSession(sessionId)
    replaceSessionMessages(sessionId, [
      ...(sessionMessages.value[sessionId] ?? []),
      message,
    ])
  }

  /** Acknowledge a user message only after storage succeeds. Retries use its stable identity. */
  async function commitUserMessage(sessionId: string, message: Extract<ChatHistoryItem, { role: 'user' }> & { id: string }) {
    if (!sessionMetas.value[sessionId])
      throw new Error('Cannot commit a message to an unknown session')
    const generation = getSessionGeneration(sessionId)
    const messages = ensureSessionMessageIds(sessionId)
    const existing = messages.find(item => item.id === message.id)
    if (existing && existing.role !== 'user')
      throw new Error('Message identity belongs to another message type')
    if (!existing)
      replaceSessionMessages(sessionId, [...messages, message], { persist: false })
    try {
      await persistSession(sessionId)
      if (getSessionGeneration(sessionId) !== generation || !sessionMetas.value[sessionId]
        || !sessionMessages.value[sessionId]?.some(item => item.id === message.id)) {
        throw new Error('Chat session changed before message persistence completed')
      }
    }
    catch (error) {
      if (!existing) {
        const current = sessionMessages.value[sessionId]
        if (current)
          replaceSessionMessages(sessionId, current.filter(item => item.id !== message.id), { persist: false })
      }
      throw error
    }
    return { status: existing ? 'existing' as const : 'inserted' as const, messageId: message.id }
  }

  /**
   * Stores a message by identity. It replaces the stored message with the same id, or appends the message.
   * Resolves after durable storage, so a retried store does not append the message twice.
   */
  async function storeMessage(sessionId: string, message: ChatHistoryItem & { id: string }) {
    if (!sessionMetas.value[sessionId])
      throw new Error('Cannot store a message in an unknown session')
    const messages = ensureSessionMessageIds(sessionId)
    const index = messages.findIndex(item => item.id === message.id)
    replaceSessionMessages(sessionId, index < 0 ? [...messages, message] : messages.with(index, message), { persist: false })
    await persistSession(sessionId)
  }

  /** Replaces fields of one stored user message. It ignores a message that the session no longer has. */
  async function updateUserMessage(sessionId: string, messageId: string, fields: Partial<Pick<Extract<ChatHistoryItem, { role: 'user' }>, 'audioTranscripts' | 'imageDescriptions'>>) {
    const messages = sessionMessages.value[sessionId]
    const index = messages?.findIndex(message => message.id === messageId) ?? -1
    const message = messages?.[index]
    if (!messages || message?.role !== 'user')
      return
    // Spreading a reactive message copies its nested arrays as proxies, which `structuredClone` rejects later.
    replaceSessionMessages(sessionId, toRaw(messages).with(index, { ...toRaw(message), ...fields }), { persist: false })
    await persistSession(sessionId)
  }

  /**
   * Stores what a card wrote back to one part of a stored reply. `partId` names the part as the bubble reads it: the id
   * of a part slice, or `slice:<index>` for a stored shape of today. The questions of today keep the state as their
   * answers. `ended` marks the part as ended.
   *
   * A write of the card runtime names its version `chain.rev` and the version `chain.after` that its event read. The part
   * takes it only on that version, so an older write never lands after a newer one.
   *
   * Resolves to `stored` after durable storage, also of a write that landed in memory before, to `stale` when the part is on another
   * version, to `gone` when the session, the reply, or the part is not there, and to `unloaded` when the messages of a
   * known session are not read yet, so the caller can try again.
   */
  async function storePartState(sessionId: string, messageId: string, partId: string, state: unknown, text: string, ended?: true, chain?: { rev: string, after?: string }): Promise<'stored' | 'stale' | 'gone' | 'unloaded'> {
    if (!sessionMetas.value[sessionId])
      return 'gone'
    const messages = sessionMessages.value[sessionId]
    if (!messages)
      return 'unloaded'
    const index = messages.findIndex(message => message.id === messageId)
    const message = messages[index]
    if (message?.role !== 'assistant' || !message.slices)
      return 'gone'
    const position = partId.startsWith('slice:') ? Number(partId.slice('slice:'.length)) : -1
    const part = message.slices.find(slice => slice.type === 'part' && slice.id === partId)
    if (chain && part?.type === 'part') {
      // The write is in memory already, and its save can have failed, so it saves again before it counts as stored.
      if (part.rev === chain.rev) {
        await persistSession(sessionId)
        return 'stored'
      }
      if (part.rev !== chain.after)
        return 'stale'
    }
    let changed = false
    const slices = toRaw(message.slices).map((slice, sliceIndex) => {
      if (slice.type === 'part' && slice.id === partId) {
        changed = true
        return { ...toRaw(slice), state, text, ...(ended ? { ended: true as const } : {}), ...(chain ? { rev: chain.rev } : {}) }
      }
      if (slice.type === 'choices' && sliceIndex === position && Array.isArray(state) && state.every(answer => typeof answer === 'string')) {
        changed = true
        return { ...toRaw(slice), answers: [...state] }
      }
      return slice
    })
    if (!changed)
      return 'gone'
    // Spreading a reactive message copies its nested arrays as proxies, which `structuredClone` rejects later.
    replaceSessionMessages(sessionId, toRaw(messages).with(index, { ...toRaw(message), slices }), { persist: false })
    await persistSession(sessionId)
    return 'stored'
  }

  /**
   * Replaces the history of a loaded session. Resolves after durable storage.
   *
   * `provisional` marks the removed messages as a cut that the caller can still undo, for example a retry before the
   * account took its new turn. The caller then calls `settleProvisionalDeletions`.
   */
  async function replaceSessionHistory(sessionId: string, next: ChatHistoryItem[], options?: { provisional?: boolean }) {
    if (!sessionMetas.value[sessionId])
      throw new Error('Cannot replace the history of an unknown session')
    recordMessageDeletions(sessionId, sessionMessages.value[sessionId] ?? [], next, options?.provisional ? 'provisional' : 'final')
    replaceSessionMessages(sessionId, next, { persist: false })
    await persistSession(sessionId)
  }

  /**
   * Ends a provisional cut of `replaceSessionHistory`. A message that the history still lacks becomes a deletion that
   * the account sync sends. A message that the caller restored is no deletion.
   */
  async function settleProvisionalDeletions(sessionId: string) {
    const meta = sessionMetas.value[sessionId]
    const provisional = meta?.provisionalDeletedMessageIds
    if (!meta || !provisional)
      return
    const kept = new Set((sessionMessages.value[sessionId] ?? []).flatMap(message => message.id ? [message.id] : []))
    const removed = provisional.filter(id => !kept.has(id))
    const next: ChatSessionMeta = { ...meta }
    delete next.provisionalDeletedMessageIds
    if (removed.length > 0)
      next.deletedMessageIds = [...new Set([...meta.deletedMessageIds ?? [], ...removed])]
    sessionMetas.value[sessionId] = next
    await persistSessionMeta(sessionId)
  }

  /** Persists a control event under its turn's session. Retries retain the original event identity. */
  async function recordInterruption(event: StoredVoiceInterruption) {
    const sessionId = event.turn.sessionId
    if (!await loadSession(sessionId))
      throw new Error('Cannot record interruption for an unknown session')
    const generation = getSessionGeneration(sessionId)
    const meta = sessionMetas.value[sessionId]
    if (!meta.controlEvents?.some(record => record.eventId === event.eventId))
      meta.controlEvents = [...(meta.controlEvents ?? []), event]
    await persistSession(sessionId)
    if (generation !== getSessionGeneration(sessionId) || !sessionMetas.value[sessionId])
      throw new Error('Session changed before interruption persistence completed')
    return { status: 'queued' as const }
  }

  /**
   * Records the messages that a user action removed, so the account sync sends their deletion. A message that leaves
   * the device any other way is not a deletion. See `deletedMessageIds` of `ChatSessionMeta`.
   */
  function recordMessageDeletions(sessionId: string, previous: readonly ChatHistoryItem[], next: readonly ChatHistoryItem[], kind: 'final' | 'provisional' = 'final') {
    const meta = sessionMetas.value[sessionId]
    if (!meta || !marksForAccountSync(meta))
      return
    const kept = new Set(next.flatMap(message => message.id ? [message.id] : []))
    const removed = previous.flatMap(message => message.id && !kept.has(message.id) ? [message.id] : [])
    if (removed.length === 0)
      return
    const field = kind === 'provisional' ? 'provisionalDeletedMessageIds' : 'deletedMessageIds'
    sessionMetas.value[sessionId] = { ...meta, [field]: [...new Set([...meta[field] ?? [], ...removed])] }
  }

  /** Removes one message by stable id or by its current history index. */
  async function deleteMessage(payload: DeleteChatMessagePayload): Promise<void> {
    if (!await loadSession(payload.sessionId))
      throw new Error('Failed to load the target chat session')

    const currentMessages = getSessionMessages(payload.sessionId)
    const nextMessages = currentMessages.filter((message, messageIndex) => {
      if (payload.messageId)
        return message.id !== payload.messageId
      if (payload.index !== undefined)
        return messageIndex !== payload.index
      return true
    })

    recordMessageDeletions(payload.sessionId, currentMessages, nextMessages)
    setSessionMessages(payload.sessionId, nextMessages)
    await releaseRemovedAssets(payload.sessionId, currentMessages, nextMessages)
  }

  /**
   * Releases the images and recordings that `previous` referenced and `next` no longer does.
   * The release queues after the save of `next`, so a stored message never references a deleted asset.
   */
  async function releaseRemovedAssets(sessionId: string, previous: readonly ChatHistoryItem[], next: readonly ChatHistoryItem[]) {
    const kept = chatAssetIdsOf(next)
    const removed = [...chatAssetIdsOf(previous)].filter(id => !kept.has(id))
    if (removed.length)
      await enqueuePersist(() => chatSessionsRepo.releaseAssets(sessionId, removed))
  }

  /**
   * Hydrate a single session's messages from IDB into memory. Idempotent —
   * subsequent calls for the same id are no-ops.
   *
   * Use when:
   * - The drawer is opening, the user is switching to a session, or any
   *   caller needs the full message list (not just the meta record).
   *
   * Expects:
   * - `sessionId` exists either in `sessionMetas` or in IDB.
   *
   * Returns:
   * - `true` when the session is in memory, or `false` when hydration failed.
   *   On IDB error, removes the id
   *   from the loading map so subsequent calls can retry rather than wedge
   *   on a stale promise. Errors are intentionally not rethrown — the
   *   failing session is simply absent from local state and the next
   *   loadSession call will retry.
   */
  async function loadSession(sessionId: string): Promise<boolean> {
    const needsCloudHydration = () => {
      const meta = sessionMetas.value[sessionId]
      return !accountSyncEnabled.value && !!meta?.cloudChatId && !cloudHydratedSessions.has(sessionId)
    }

    if (loadedSessions.has(sessionId) && !staleSessions.has(sessionId) && !needsCloudHydration()) {
      return true
    }
    // A synchronized snapshot already carries the canonical hydrated
    // messages. Trust it instead of letting this follower merge an older IDB
    // record and publish that stale full-store proposal back to the leader.
    if (Object.hasOwn(sessionMessages.value, sessionId) && hasKnownSession(sessionId) && !staleSessions.has(sessionId) && !needsCloudHydration()) {
      loadedSessions.add(sessionId)
      return true
    }
    if (loadingSessions.has(sessionId)) {
      return await loadingSessions.get(sessionId)!
    }

    const loadPromise = (async () => {
      try {
        if (!loadedSessions.has(sessionId) || staleSessions.has(sessionId)) {
          const metaBeforeRead = sessionMetas.value[sessionId]
          const stored = await chatSessionsRepo.getSession(sessionId)
          // Re-check existence after the IDB read. Deletion or an account
          // change can remove this session while the read is pending.
          if (!sessionMetas.value[sessionId])
            return false
          if (staleSessions.has(sessionId) && !stored)
            return false
          if (stored) {
            const currentMessages = sessionMessages.value[sessionId] ?? []
            const mergedMessages = mergeLoadedSessionMessages(stored.messages, currentMessages)

            // A change of the metadata during the read is newer than the record, for example a pin while the
            // conversation list loads. It stays, and its own save writes it.
            if (sessionMetas.value[sessionId] === metaBeforeRead)
              sessionMetas.value[sessionId] = stored.meta
            replaceSessionMessages(sessionId, mergedMessages, { persist: false })
            ensureGeneration(sessionId)

            if (mergedMessages !== stored.messages)
              await persistSession(sessionId)
          }
          staleSessions.delete(sessionId)
          loadedSessions.add(sessionId)
        }

        // Local and cloud hydration are separate. A failed cloud pull leaves
        // the local view usable and keeps the next selection eligible to retry.
        if (needsCloudHydration())
          await pullCloudMessages(sessionId)

        // Missing IDB payloads still need a valid canonical conversation.
        // This action runs in the elected leader, so the initialized history
        // is published once rather than independently by every follower.
        ensureSession(sessionId)

        return true
      }
      catch (err) {
        // Do NOT add to loadedSessions on failure — the next call should
        // retry rather than fast-return on stale "already loaded" state.
        console.warn('[chat-session] loadSession failed for', sessionId, errorMessageFrom(err))
        return false
      }
    })()

    loadingSessions.set(sessionId, loadPromise)
    try {
      return await loadPromise
    }
    finally {
      // Always drain the loading map so a transient failure does not leave
      // a permanent wedge entry.
      loadingSessions.delete(sessionId)
    }
  }

  /** Forces the next session load to merge the latest IndexedDB record into memory. */
  async function refreshSession(sessionId: string): Promise<boolean> {
    staleSessions.add(sessionId)
    loadedSessions.delete(sessionId)
    return loadSession(sessionId)
  }

  /**
   * Mint a new session for `characterId`, optionally seeding it with messages
   * and / or a title. Persists the new session and its index entry, then
   * (when signed in) kicks off a fire-and-forget cloud reconcile so the new
   * session gets a `cloudChatId` before the first message lands.
   *
   * Use when:
   * - The drawer's "+ New" button fires, the active card changes and the
   *   user has no session for that card yet, or `forkSession` needs a new
   *   destination.
   *
   * Expects:
   * - The store is initialized (or being initialized via `initialize()`).
   *
   * Returns:
   * - The new session id. When `setActive` is not `false` the session is
   *   also made the active one.
   *
   * `setActive` writes two things: the session that the index records for the character, and the selection of the
   * window that runs this action. The synchronization leader runs this action for every window, so that window is
   * the leader. A caller that resolves a session for another window passes `selectInWindow: false` and selects the
   * returned id itself.
   */
  async function createSession(characterId: string, options?: {
    setActive?: boolean
    /** @default the value of `setActive` */
    selectInWindow?: boolean
    messages?: ChatHistoryItem[]
    title?: string
    bindings?: string[]
    parentSessionId?: string
    hidden?: boolean
    recipeId?: string
    task?: ChatSessionTask
  }) {
    // A chat belongs to one character. A device without characters has no chat to open.
    if (!characterId)
      throw new Error('A chat session needs a character')
    const storageScopeId = getStorageScopeId()
    const cloudAccountId = getCloudSyncAccountId()
    const sessionId = nanoid()
    const now = Date.now()
    const meta: ChatSessionMeta = {
      sessionId,
      userId: storageScopeId,
      characterId,
      title: options?.title,
      // A caller can pass reactive bindings, such as a parent session's. IndexedDB stores only a plain copy.
      bindings: options?.bindings ? [...options.bindings] : undefined,
      parentSessionId: options?.parentSessionId,
      hidden: options?.hidden,
      recipeId: options?.recipeId,
      task: options?.task ? { ...options.task } : undefined,
      createdAt: now,
      updatedAt: now,
    }

    const initialMessages = options?.messages?.length ? cloneDeep(options.messages) : []

    sessionMetas.value[sessionId] = meta
    replaceSessionMessages(sessionId, initialMessages, { persist: false })
    loadedSessions.add(sessionId)
    ensureGeneration(sessionId)

    if (!index.value)
      index.value = { userId: storageScopeId, characters: {} }

    const characterIndex = index.value.characters[characterId] ?? {
      activeSessionId: sessionId,
      sessions: {},
    }
    characterIndex.sessions[sessionId] = meta
    // `setActive: false` keeps the selection of the window. A character without an opened session still opens this
    // one, so a later call reuses it and creates no second conversation.
    const characterHasNoSession = !sessionMetas.value[characterIndex.activeSessionId]
    if (options?.setActive !== false || (characterHasNoSession && opensByDefault(meta) && !meta.bindings?.length && !meta.recipeId))
      characterIndex.activeSessionId = sessionId
    index.value.characters[characterId] = characterIndex

    const record: ChatSessionRecord = { meta, messages: initialMessages }
    await enqueuePersist(() => chatSessionsRepo.saveSession(sessionId, record))
    await persistIndex()

    if (options?.selectInWindow ?? options?.setActive !== false)
      activeSessionId.value = sessionId

    captureAnalyticsEvent('conversation_created', {
      conversation_id: sessionId,
      source: options?.messages?.length ? 'fork' : 'new_session',
      character_id: characterId,
      cloud_synced: cloudAccountId !== null && chatSyncEnabled.value,
    })

    // Fire-and-forget cloud reconcile so the freshly-minted session gets a
    // `cloudChatId` (POST /api/v1/chats) before the user types into it.
    // Reentrant: `reconcileCloudSessions` itself guards on `cloudReconcileTask`
    // so concurrent triggers collapse to a single in-flight task.
    if (cloudAccountId !== null && !accountSyncEnabled.value)
      void reconcileCloudSessions()

    return sessionId
  }

  /**
   * Adds the chats of an import from another AI app as sessions of `characterId`. Resolves to the new session ids.
   *
   * The call writes the records and the metadata. It does not keep the messages in memory, so an import of a long
   * history does not hold every message. `loadSession` reads a session when the user opens it. The call selects no
   * session. A character without sessions gets the newest chat of the call as its index session.
   *
   * A session keeps the times of the other app. A message without an id gets one.
   */
  async function addImportedSessions(
    characterId: string,
    origin: ChatSessionImportOrigin,
    chats: Array<{ title?: string, createdAt?: number, updatedAt?: number, messages: ChatHistoryItem[] }>,
  ) {
    if (!ready.value)
      await initialize()

    const storageScopeId = getStorageScopeId()
    const now = Date.now()
    if (!index.value)
      index.value = { userId: storageScopeId, characters: {} }
    const characterIndex = index.value.characters[characterId] ?? { activeSessionId: '', sessions: {} }

    const records: ChatSessionRecord[] = chats.map((chat) => {
      const messages = chat.messages.map(message => message.id ? message : { ...message, id: nanoid() })
      const summary = summarizeSessionMessages(messages)
      const createdAt = chat.createdAt ?? messages.find(message => message.createdAt !== undefined)?.createdAt ?? now
      return {
        meta: {
          sessionId: nanoid(),
          userId: storageScopeId,
          characterId,
          title: chat.title,
          createdAt,
          updatedAt: chat.updatedAt ?? summary.lastAt ?? createdAt,
          summary,
          imported: { ...origin },
        },
        messages,
      }
    })

    for (const { meta } of records) {
      sessionMetas.value[meta.sessionId] = meta
      characterIndex.sessions[meta.sessionId] = meta
      ensureGeneration(meta.sessionId)
    }
    if (!characterIndex.activeSessionId && records.length)
      characterIndex.activeSessionId = records.reduce((newest, record) => record.meta.updatedAt > newest.meta.updatedAt ? record : newest).meta.sessionId
    index.value.characters[characterId] = characterIndex

    // A write can fail in the middle of the batch, for example on a full device. The sessions without a record then
    // leave the state, and the index still saves, so the owner can delete each stored record with its import.
    const stored = new Set<string>()
    try {
      await enqueuePersist(async () => {
        for (const record of records) {
          await chatSessionsRepo.saveSession(record.meta.sessionId, cloneDeep(record))
          stored.add(record.meta.sessionId)
        }
      })
    }
    catch (error) {
      for (const { meta } of records) {
        if (stored.has(meta.sessionId))
          continue
        delete sessionMetas.value[meta.sessionId]
        delete characterIndex.sessions[meta.sessionId]
        if (characterIndex.activeSessionId === meta.sessionId)
          characterIndex.activeSessionId = ''
      }
      await persistIndex()
      throw error
    }
    await persistIndex()

    return records.map(record => record.meta.sessionId)
  }

  /** Updates a session title locally and mirrors it to the cloud when mapped. */
  async function renameSession(sessionId: string, title: string): Promise<boolean> {
    const meta = sessionMetas.value[sessionId]
    if (!meta)
      return false

    const normalizedTitle = title.trim()
    sessionMetas.value[sessionId] = {
      ...meta,
      title: normalizedTitle || undefined,
      // The account sync sends the title with the other fields of the session.
      ...(accountSyncEnabled.value ? {} : { cloudTitlePending: normalizedTitle }),
    }
    await persistSessionMeta(sessionId)

    if (!accountSyncEnabled.value)
      void syncPendingSessionTitle(sessionId)

    return true
  }

  /**
   * Changes the metadata of each known session, then saves it. A session that another window deleted is skipped.
   * Every change reaches memory before the first wait, so an action that runs during the writes sees all of them.
   */
  async function updateSessionMetas(sessionIds: string[], change: (meta: ChatSessionMeta) => ChatSessionMeta) {
    const changedIds: string[] = []
    for (const sessionId of sessionIds) {
      const meta = sessionMetas.value[sessionId]
      if (!meta)
        continue
      sessionMetas.value[sessionId] = change(meta)
      changedIds.push(sessionId)
    }
    await persistSessionMetas(changedIds)
  }

  /** Pins or unpins a conversation. The conversation list shows pinned conversations first. */
  async function setSessionPinned(sessionId: string, pinned: boolean) {
    await updateSessionMetas([sessionId], meta => ({ ...meta, pinnedAt: pinned ? Date.now() : undefined }))
  }

  /**
   * Whether a character can open the conversation without a choice of the user, for example after a deletion. A hidden
   * conversation is the own space of a background task. An archived one is read-only.
   */
  function opensByDefault(meta: ChatSessionMeta | undefined) {
    return !!meta && !meta.hidden && meta.archivedAt === undefined
  }

  /**
   * The conversation that a character opens without a choice of the user: its index session while that one opens by
   * default, else its first one that does.
   */
  function defaultSessionOf(characterId: string) {
    const characterIndex = getCharacterIndex(characterId)
    if (!characterIndex)
      return undefined
    return [characterIndex.activeSessionId, ...Object.keys(characterIndex.sessions)]
      .find(sessionId => opensByDefault(sessionMetas.value[sessionId]))
  }

  /**
   * Archives or restores conversations. An archived conversation leaves the conversation list and loses its pin.
   *
   * A character does not open an archived conversation on its own. When the conversation that a character opens is
   * archived, the character opens its first conversation that is not archived, or a new one, as after a deletion.
   *
   * @returns The conversation that each character of the conversations opens now. A window that shows an archived
   * conversation moves to it.
   */
  async function setSessionsArchived(sessionIds: string[], archived: boolean): Promise<Record<string, string>> {
    const archivedAt = Date.now()
    await updateSessionMetas(sessionIds, meta => archived
      ? { ...meta, archivedAt, pinnedAt: undefined }
      : { ...meta, archivedAt: undefined })

    const opened: Record<string, string> = {}
    const characterIds = new Set(sessionIds
      .map(sessionId => sessionMetas.value[sessionId]?.characterId)
      .filter(characterId => characterId !== undefined))
    for (const characterId of characterIds) {
      const characterIndex = index.value?.characters[characterId]
      if (!characterIndex)
        continue
      if (archived && sessionMetas.value[characterIndex.activeSessionId]?.archivedAt !== undefined) {
        const fallbackId = defaultSessionOf(characterId)
        if (fallbackId) {
          characterIndex.activeSessionId = fallbackId
          await persistIndex()
        }
        else {
          const replacementSessionId = await createSession(characterId, { setActive: false })
          const replacementCharacterIndex = index.value?.characters[characterId]
          if (replacementCharacterIndex) {
            replacementCharacterIndex.activeSessionId = replacementSessionId
            await persistIndex()
          }
        }
      }
      const openedSessionId = index.value?.characters[characterId]?.activeSessionId
      if (openedSessionId)
        opened[characterId] = openedSessionId
    }
    return opened
  }

  async function syncPendingSessionTitle(sessionId: string): Promise<boolean> {
    const meta = sessionMetas.value[sessionId]
    const title = meta?.cloudTitlePending
    // While chat sync is off, the title stays pending. The reconcile after the next sync sends it.
    if (!meta?.cloudChatId || title === undefined || !chatSyncEnabled.value)
      return false

    try {
      const remote = await getCloudMapper().updateChat(meta.cloudChatId, { title })
      const latest = sessionMetas.value[sessionId]
      if (!latest || latest.cloudTitlePending !== title)
        return true

      sessionMetas.value[sessionId] = {
        ...latest,
        title: remote.title ?? undefined,
        cloudTitlePending: undefined,
      }
      await persistSessionMeta(sessionId)
      return true
    }
    catch (error) {
      console.warn('[chat-sync] Failed to update conversation title:', errorMessageFrom(error))
      return false
    }
  }

  /**
   * Permanently removes every session of a character, with their cloud copies. The recycle bin calls it when a
   * deleted character's retention ends.
   *
   * It reads the stored index first. A device without a selected character does not load the index at start, and
   * the sessions of the character must still go.
   *
   * @returns The number of removed sessions.
   */
  async function deleteCharacterSessions(characterId: string) {
    const storageScopeId = getStorageScopeId()
    if (!index.value || index.value.userId !== storageScopeId)
      await loadIndexForUser(storageScopeId)
    const sessionIds = new Set(Object.keys(index.value?.characters[characterId]?.sessions ?? {}))
    for (const meta of Object.values(sessionMetas.value)) {
      if (meta.characterId === characterId)
        sessionIds.add(meta.sessionId)
    }
    if (sessionIds.size > 0)
      await deleteSessions([...sessionIds], { leaveEmpty: true })
    if (index.value?.characters[characterId]) {
      delete index.value.characters[characterId]
      await persistIndex()
    }
    return sessionIds.size
  }

  /**
   * Permanently removes one session locally and tombstones its cloud identity.
   * See {@link deleteSessions}.
   */
  async function deleteSession(sessionId: string) {
    await deleteSessions([sessionId])
  }

  /**
   * Permanently removes sessions locally and tombstones their cloud identities.
   *
   * A character whose index session is removed gets another one only after all removals. A
   * batch never loads or creates a session that a later id in it removes.
   * A window that shows a removed session moves to the index session.
   * Cloud failures are logged but do not restore the local sessions. A
   * tombstone prevents the next reconcile from importing them again.
   *
   * By default, a character that loses its last session gets a new empty one. With `leaveEmpty`, it gets none.
   * A caller that removes the character after its sessions uses this option.
   */
  async function deleteSessions(sessionIds: string[], options?: { leaveEmpty?: boolean, fromAccount?: boolean }) {
    const storageScopeId = getStorageScopeId()
    const cloudAccountId = getCloudSyncAccountId()
    const boundAccountId = getBoundAccountId()
    const removed: Array<TaskContextOwner & { sessionId: string, cloudChatId?: string, staysOnDevice: boolean }> = []
    // Each character that lost a session. The value is true when this window displayed one of the removed sessions.
    const affectedCharacters = new Map<string, boolean>()

    for (const sessionId of new Set(sessionIds)) {
      const meta = sessionMetas.value[sessionId]
      if (meta && (meta.userId !== storageScopeId || meta.sessionId !== sessionId))
        continue

      // Keep a monotonic tombstone in memory so queued and streaming sends that
      // captured the previous generation cannot become current again after the
      // session record is removed.
      bumpSessionGeneration(sessionId)
      if (!meta)
        continue

      // Snapshot count before the in-memory wipe below zeroes it out.
      const messageCount = (sessionMessages.value[sessionId] ?? []).length
      // A deletion that the account sync brings from another device is not an action of the user on this device.
      if (!options?.fromAccount) {
        captureAnalyticsEvent('conversation_deleted', {
          conversation_id: sessionId,
          message_count: messageCount,
          cloud_synced: !!meta.cloudChatId,
        })
      }

      const wasActive = activeSessionId.value === sessionId
      affectedCharacters.set(meta.characterId, (affectedCharacters.get(meta.characterId) ?? false) || wasActive)
      removed.push({ ...taskContextOwner(meta), sessionId, cloudChatId: meta.cloudChatId, staysOnDevice: staysOnDevice(meta) })

      // Every in-memory and index mutation happens before the first await.
      // A `persistSession` that runs during a later await then writes an index
      // without these entries, so the rows cannot come back after a reload.
      delete sessionMetas.value[sessionId]
      delete sessionMessages.value[sessionId]
      loadedSessions.delete(sessionId)
      staleSessions.delete(sessionId)
      cloudHydratedSessions.delete(sessionId)
      loadingSessions.delete(sessionId)

      const characterIndex = index.value?.characters[meta.characterId]
      if (characterIndex) {
        delete characterIndex.sessions[sessionId]
        if (characterIndex.activeSessionId === sessionId)
          characterIndex.activeSessionId = ''
      }
    }

    if (removed.length === 0)
      return

    for (const owner of removed) {
      const { sessionId } = owner
      await enqueuePersist(() => chatSessionsRepo.deleteSession(sessionId, owner))
      // Drop any pending outbox sends for this session. Pushing messages to a
      // deleted chat is wasted work and can surface as a server-side 404/410
      // next time we drain.
      if (cloudAccountId)
        await enqueuePersist(() => chatSessionsRepo.dropOutboxForSession(cloudAccountId, sessionId))
    }
    await persistIndex()
    await refreshOutboxPendingCount()

    if (boundAccountId && accountSyncEnabled.value) {
      // The account sync sends each deletion from this list. A session without a cloud chat is in it too: its first
      // push can be in flight. The account ignores the deletion of a chat that it never got.
      // The deletion waits under the bound account while the session is not verified, so it reaches the account later.
      for (const { sessionId, cloudChatId, staysOnDevice: local } of removed) {
        if (!local && !options?.fromAccount)
          await enqueuePersist(() => chatSessionsRepo.addTombstone(boundAccountId, cloudChatId ?? sessionId))
      }
      await refreshTombstonePendingCount()
    }
    else if (cloudAccountId) {
      for (const { sessionId, cloudChatId } of removed) {
        const remoteChatId = cloudChatId ?? sessionId
        // Tombstone first: even if the cloud DELETE never reaches the server
        // (offline, transient 5xx), the next reconcile will see the remote id
        // here and skip the adopt branch — preventing the ghost-session bug
        // where the server still has the row and re-creates the local mapping.
        // The reconcile-driven `drainTombstones` retries failed DELETEs.
        await enqueuePersist(() => chatSessionsRepo.addTombstone(cloudAccountId, remoteChatId))
        // While chat sync is off, the tombstone waits. `drainTombstones` sends the deletion after the next sync.
        if (cloudChatId && chatSyncEnabled.value) {
          getCloudMapper().deleteChat(cloudChatId).then(
            async () => {
              // Server confirmed the delete; reconcile will not see this id again,
              // so we can drop the tombstone.
              await enqueuePersist(() => chatSessionsRepo.removeTombstones(cloudAccountId, [cloudChatId]))
            },
            (err) => {
              console.warn('[chat-sync] DELETE /api/v1/chats failed for', sessionId, errorMessageFrom(err))
            },
          )
        }
      }
    }

    for (const [characterId, wasActive] of affectedCharacters) {
      const characterIndex = index.value?.characters[characterId]
      const fallbackId = defaultSessionOf(characterId)

      // Persisted character fallback is shared, but live selection is local to
      // the window that was displaying the deleted session.
      if (fallbackId && characterIndex) {
        characterIndex.activeSessionId = fallbackId
        if (wasActive) {
          activeSessionId.value = fallbackId
          await loadSession(fallbackId)
        }
        await persistIndex()
        continue
      }
      if (options?.leaveEmpty) {
        if (characterIndex && Object.keys(characterIndex.sessions).length === 0)
          delete index.value?.characters[characterId]
        await persistIndex()
        continue
      }

      // A deletion from another device creates no replacement here: each device would create and upload its own.
      // The character creates a session when the user opens it. A window that shows the removed session needs one now.
      if (options?.fromAccount && !wasActive) {
        await persistIndex()
        continue
      }

      const replacementSessionId = await createSession(characterId, { setActive: wasActive })
      if (!wasActive) {
        // The synchronized leader may be displaying a different character, but
        // this replacement is still the canonical fallback for the character
        // whose final session was deleted. Persist that index choice without
        // navigating the leader's window-local selection.
        const replacementCharacterIndex = index.value?.characters[characterId]
        if (replacementCharacterIndex) {
          replacementCharacterIndex.activeSessionId = replacementSessionId
          await persistIndex()
        }
      }
    }
  }

  /**
   * Load the per-user index, pick (or mint) the active session for the
   * current character, and hydrate it into memory. Reentrant: concurrent
   * callers share a single in-flight promise so a rapid `[userId, characterId]`
   * change burst does not produce duplicate sessions.
   */
  async function ensureActiveSessionForCharacter(requestedCharacterId?: string): Promise<string> {
    const myEpoch = ensureActiveEpoch
    const isStaleEpoch = () => myEpoch !== ensureActiveEpoch
    const storageScopeId = getStorageScopeId()
    const characterId = requestedCharacterId || getCurrentCharacterId()
    // The card store selects a character in `initialize`. Before that, no conversation is open.
    if (!characterId)
      return ''

    const slotKey = JSON.stringify([myEpoch, storageScopeId, characterId])
    const existing = ensureActivePromises.get(slotKey)
    if (existing)
      return existing

    const pending = (async () => {
      if (!index.value || index.value.userId !== storageScopeId)
        await loadIndexForUser(storageScopeId)
      if (isStaleEpoch())
        return ''

      // This function resolves the session for the window that asked, and that window selects the returned id.
      // It runs in the leader, so it must not write the selection here: the leader window can show another session.
      const characterIndex = getCharacterIndex(characterId)
      if (!characterIndex)
        return createSession(characterId, { selectInWindow: false })

      if (!characterIndex.activeSessionId)
        return createSession(characterId, { selectInWindow: false })

      // Use the public action so follower hydration is routed to the elected
      // leader instead of becoming a stale full-state proposal.
      await useChatSessionStore(pinia).loadSession(characterIndex.activeSessionId)
      return characterIndex.activeSessionId
    })()
    ensureActivePromises.set(slotKey, pending)
    try {
      return await pending
    }
    finally {
      // Only release the slot if we still own it. A user swap mid-flight
      // bumps the epoch and `resetAllSessions` already cleared the map.
      if (ensureActivePromises.get(slotKey) === pending)
        ensureActivePromises.delete(slotKey)
    }
  }

  /**
   * Lookup local sessionId from a cloud chatId.
   *
   * Used when receiving `newMessages` push events that only carry `chatId`.
   * Returns `undefined` if the chat is not yet mapped to a local session.
   */
  function findSessionIdByCloudChatId(cloudChatId: string): string | undefined {
    for (const meta of Object.values(sessionMetas.value)) {
      if (meta.cloudChatId === cloudChatId)
        return meta.sessionId
    }
    return undefined
  }

  function clearPendingCloudMessages(ids: Iterable<string>, removeThumbnails = false) {
    for (const id of ids) {
      pendingCloudMessageIds.delete(id)
      if (removeThumbnails) {
        ownedCloudThumbnailIds.delete(id)
        cloudImageThumbnails.delete(id)
      }
    }
  }

  /**
   * Merge cloud-sourced messages into a local session, deduping by id and
   * advancing `cloudMaxSeq`. Locally-authored versions of the same id are
   * preserved (their slices / tool calls carry richer content than the wire
   * format) — only truly new ids are appended.
   *
   * Messages with image attachments show ThumbHash previews in memory while
   * their originals download, without advancing `cloudMaxSeq` or saving to
   * IndexedDB until the originals are stored locally.
   */
  async function applyCloudMessagesToSession(
    sessionId: string,
    payload: CloudMergePayload,
    mergeEpoch: number,
    onPreviewReady?: () => void,
  ) {
    const initialMeta = sessionMetas.value[sessionId]
    if (mergeEpoch !== reconcileEpoch || !initialMeta) {
      onPreviewReady?.()
      return
    }

    const current = sessionMessages.value[sessionId] ?? []
    const knownIds = new Set(current.map(message => message.id))
    const incoming = payload.messages.filter(message => !knownIds.has(message.id))
    const withImages = incoming.filter(message => message.attachments?.length)
    const merged = mergeCloudMessagesIntoLocal(current, initialMeta.cloudMaxSeq ?? 0, payload)

    if (withImages.length === 0) {
      onPreviewReady?.()
      if (!merged.dirty)
        return

      sessionMessages.value[sessionId] = merged.messages
      sessionMetas.value[sessionId] = { ...initialMeta, cloudMaxSeq: merged.maxSeq }
      void persistSession(sessionId)
      return
    }

    const speculativeIds = new Set(incoming.map(message => message.id))
    for (const id of speculativeIds)
      pendingCloudMessageIds.add(id)
    for (const message of withImages) {
      const thumbnails = message.attachments!.map(attachment => attachment.thumbnail)
      if (thumbnails.some(Boolean)) {
        ownedCloudThumbnailIds.add(message.id)
        cloudImageThumbnails.set(message.id, thumbnails)
      }
    }
    sessionMessages.value[sessionId] = merged.messages
    onPreviewReady?.()

    let attachmentRefs: Map<string, string>
    try {
      attachmentRefs = await downloadCloudMessageAttachments(withImages, sessionId, cloudAttachmentOptions)
    }
    catch (error) {
      clearPendingCloudMessages(speculativeIds, true)
      if (mergeEpoch === reconcileEpoch) {
        if (sessionMessages.value[sessionId])
          sessionMessages.value[sessionId] = sessionMessages.value[sessionId].filter(message => !message.id || !speculativeIds.has(message.id))
        cloudHydratedSessions.delete(sessionId)
      }
      throw error
    }

    clearPendingCloudMessages(speculativeIds)
    const meta = sessionMetas.value[sessionId]
    if (mergeEpoch !== reconcileEpoch || !meta)
      return

    const hydratedById = new Map(withImages.map(wire => [wire.id, wireMessageToLocal(wire, attachmentRefs)]))
    const latest = sessionMessages.value[sessionId] ?? []
    sessionMessages.value[sessionId] = latest.map(message => (message.id ? hydratedById.get(message.id) : undefined) ?? message)
    sessionMetas.value[sessionId] = { ...meta, cloudMaxSeq: Math.max(meta.cloudMaxSeq ?? 0, merged.maxSeq) }
    void persistSession(sessionId)
  }

  function mergeCloudMessagesIntoSession(
    sessionId: string,
    payload: CloudMergePayload,
    onPreviewReady?: () => void,
  ): Promise<void> {
    const mergeEpoch = reconcileEpoch
    const previous = cloudMergeTasks.get(sessionId) ?? Promise.resolve()
    const task = previous
      .catch(() => undefined)
      .then(() => applyCloudMessagesToSession(sessionId, payload, mergeEpoch, onPreviewReady))
      .finally(() => {
        if (cloudMergeTasks.get(sessionId) === task)
          cloudMergeTasks.delete(sessionId)
      })
    cloudMergeTasks.set(sessionId, task)
    return task
  }

  /**
   * Pull-and-merge gap fill for a single session. Safe to call multiple
   * times; uses `meta.cloudMaxSeq` as the cursor.
   */
  async function pullCloudMessages(sessionId: string) {
    if (!wsClient || wsClient.status() !== 'open')
      return
    const meta = sessionMetas.value[sessionId]
    if (!meta?.cloudChatId)
      return

    try {
      const result = await wsClient.pullMessages({
        chatId: meta.cloudChatId,
        afterSeq: meta.cloudMaxSeq ?? 0,
      })
      const payload = {
        messages: result.messages,
        toSeq: result.seq,
      }
      if (!result.messages.some(message => message.attachments?.length)) {
        await mergeCloudMessagesIntoSession(sessionId, payload)
      }
      else {
        const previewReady = Promise.withResolvers<void>()
        const mergeTask = mergeCloudMessagesIntoSession(sessionId, payload, () => previewReady.resolve())
        void mergeTask.catch((err) => {
          previewReady.resolve()
          console.warn('[chat-sync] message merge failed for', sessionId, errorMessageFrom(err))
        })
        await previewReady.promise
      }
      cloudHydratedSessions.add(sessionId)
    }
    catch (err) {
      console.warn('[chat-sync] pullMessages failed for', sessionId, errorMessageFrom(err))
    }
  }

  /**
   * Reconcile local sessions against the server `chats` table. Called after
   * the local index loads and after every successful (re)connect.
   *
   * - Local sessions without a `cloudChatId` either claim a remote chat with
   *   the same id or trigger `POST /api/v1/chats` to mint one.
   * - Remote chats that have no local mapping are adopted as empty-shell
   *   sessions; their messages are pulled lazily on first `loadSession`.
   * - Remote chats whose id is in the user's tombstone set are skipped — the
   *   user already deleted them locally and the server-side soft-delete may
   *   not have committed yet.
   *
   * Reentrant: a single in-flight task is shared across concurrent callers.
   * If a new "open" event fires while a reconcile is running, a follow-up
   * pass is scheduled in `finally` so catch-up pulls do not get lost.
   */
  async function reconcileCloudSessions(): Promise<void> {
    if (cloudReconcileTask) {
      pendingReconcile = true
      return cloudReconcileTask
    }

    const myEpoch = reconcileEpoch
    const isStaleEpoch = () => myEpoch !== reconcileEpoch

    const reconcileTask = (async () => {
      const currentUserId = getCloudSyncAccountId()
      if (!currentUserId) {
        console.info('[chat-sync] reconcile skipped: no verified profile-matched account')
        return
      }
      if (!chatSyncEnabled.value) {
        console.info('[chat-sync] reconcile skipped: chat sync is off on this device')
        return
      }
      if (accountSyncEnabled.value)
        return
      if (!await profilesStore.ensureAccountProfile(currentUserId))
        return
      if (isStaleEpoch() || getCloudSyncAccountId() !== currentUserId)
        return

      console.info('[chat-sync] reconcile start', { userId: currentUserId, serverUrl: SERVER_URL })
      const mapper = getCloudMapper()

      let remoteChats
      try {
        remoteChats = await mapper.listChats()
      }
      catch (err) {
        console.warn('[chat-sync] listChats failed; skipping reconcile this round:', errorMessageFrom(err))
        return
      }
      if (isStaleEpoch() || getCloudSyncAccountId() !== currentUserId)
        return
      console.info('[chat-sync] listChats →', remoteChats.length, 'remote chats')

      // Snapshot local metas inside this profile (excluding local-only sessions).
      const localOwnedMetas = Object.values(sessionMetas.value).filter(meta => !staysLocal(meta))
      const plan = reconcileLocalAndRemote(localOwnedMetas, remoteChats)

      // Tombstones: drop adopt entries for chats the user already deleted.
      // The server's soft-delete may not have committed yet (offline DELETE
      // path), so we still need to remember "do not re-adopt this id".
      const tombstones = await chatSessionsRepo.getTombstones(currentUserId)
      if (isStaleEpoch())
        return
      if (tombstones.length > 0) {
        const tombstoneSet = new Set(tombstones)
        plan.adopt = plan.adopt.filter(chat => !tombstoneSet.has(chat.id))
        // Server-confirmed deletions: any tombstone that no longer appears
        // in the remote list can be cleared.
        const remoteIds = new Set(remoteChats.map(chat => chat.id))
        const stale = tombstones.filter(id => !remoteIds.has(id))
        if (stale.length > 0)
          await enqueuePersist(() => chatSessionsRepo.removeTombstones(currentUserId, stale))
      }

      if (isStaleEpoch())
        return

      // claim: remote chat already exists with the same id; just bind.
      for (const action of plan.claim) {
        const meta = sessionMetas.value[action.sessionId]
        if (!meta)
          continue
        sessionMetas.value[action.sessionId] = { ...meta, cloudChatId: action.cloudChatId }
        void persistSessionMeta(action.sessionId)
      }

      // A title change is not delivered by the chat message WebSocket. Apply
      // the remote title during reconciliation unless this session has a
      // locally persisted title waiting for delivery.
      const remoteById = new Map(remoteChats.map(chat => [chat.id, chat]))
      const titleSyncSessions: string[] = []
      for (const sessionId of Object.keys(sessionMetas.value)) {
        // Each title save waits. An archive, a pin, or a move during the wait replaces the metadata, so read the latest.
        const meta = sessionMetas.value[sessionId]
        if (!meta || staysLocal(meta))
          continue
        const remote = remoteById.get(meta.cloudChatId ?? meta.sessionId)
        if (!remote)
          continue
        if (meta.cloudTitlePending !== undefined) {
          if (meta.cloudChatId)
            titleSyncSessions.push(meta.sessionId)
          continue
        }

        const remoteTitle = remote.title ?? undefined
        if (meta.title === remoteTitle)
          continue
        sessionMetas.value[meta.sessionId] = { ...meta, title: remoteTitle }
        await persistSessionMeta(meta.sessionId)
      }

      // reassign: move a session to the character of its remote chat.
      for (const action of plan.reassign) {
        const meta = sessionMetas.value[action.sessionId]
        if (!meta || !index.value)
          continue

        const previousCharacterIndex = index.value.characters[meta.characterId]
        if (previousCharacterIndex) {
          delete previousCharacterIndex.sessions[action.sessionId]
          // The previous character opens another of its sessions next time. An
          // empty id makes it create a session, as after a deletion.
          if (previousCharacterIndex.activeSessionId === action.sessionId)
            previousCharacterIndex.activeSessionId = Object.keys(previousCharacterIndex.sessions).find(id => sessionMetas.value[id]) ?? ''
        }

        const reassignedMeta: ChatSessionMeta = { ...meta, characterId: action.characterId }
        sessionMetas.value[action.sessionId] = reassignedMeta
        const characterIndex = index.value.characters[action.characterId] ?? {
          activeSessionId: '',
          sessions: {},
        }
        characterIndex.sessions[action.sessionId] = reassignedMeta
        index.value.characters[action.characterId] = characterIndex

        // `loadSession` takes the meta of the stored record, so the record
        // must change too. `persistSession` is not used here, because it
        // writes the messages in memory, and this session is possibly not loaded.
        await enqueuePersist(async () => {
          const stored = await chatSessionsRepo.getSession(action.sessionId)
          if (stored) {
            await chatSessionsRepo.saveSession(action.sessionId, {
              meta: { ...stored.meta, characterId: action.characterId },
              messages: stored.messages,
            })
          }
        })
      }
      if (isStaleEpoch())
        return

      // create: POST /api/v1/chats and bind. Mapper handles 409-as-claim.
      const createResults = await applyCreateActions(mapper, plan.create)
      if (isStaleEpoch())
        return
      for (const result of createResults) {
        if (!result.cloudChatId)
          continue
        const meta = sessionMetas.value[result.sessionId]
        if (!meta)
          continue
        const hasPendingTitle = meta.cloudTitlePending !== undefined
        const titleWasCreated = hasPendingTitle && (
          result.remoteTitle === meta.cloudTitlePending
          || (meta.cloudTitlePending === '' && result.remoteTitle === null)
        )
        const createdMeta: ChatSessionMeta = {
          ...meta,
          cloudChatId: result.cloudChatId,
          ...(titleWasCreated ? { cloudTitlePending: undefined } : {}),
        }
        sessionMetas.value[result.sessionId] = createdMeta
        await persistSessionMeta(result.sessionId)
        if (hasPendingTitle && !titleWasCreated)
          titleSyncSessions.push(result.sessionId)

        // Queue the read and the writes together so a memory erasure cannot leave old text in a later row.
        await enqueuePersist(async () => {
          const localMessages = sessionMessages.value[result.sessionId] ?? (await chatSessionsRepo.getSession(result.sessionId))?.messages ?? []
          for (const message of localMessages) {
            if (isStaleEpoch())
              return
            const messageId = message.id
            if (!messageId || !isCloudSyncableMessage(message))
              continue
            const text = extractMessageText(message)
            const imageRefs = imageAttachmentRefsOf(message)
            if (!text && !imageRefs.length)
              continue
            await chatSessionsRepo.enqueueOutbox(currentUserId, {
              messageId,
              sessionId: result.sessionId,
              cloudChatId: result.cloudChatId,
              role: message.role as CloudSyncableRole,
              content: text,
              imageRefs,
              replyToMessageId: message.replyToMessageId,
              attempts: 0,
              queuedAt: Date.now(),
            })
          }
        })
        if (isStaleEpoch())
          return
      }

      // adopt: remote-only chats become empty local sessions. Messages get
      // pulled the first time the user opens them via `loadSession`.
      for (const remote of plan.adopt) {
        // A local session holds one character. A chat with no character or with many stays on the server.
        const characterId = characterIdOfRemoteChat(remote)
        if (!characterId || sessionMetas.value[remote.id])
          continue
        const now = Date.now()
        const storageScopeId = getStorageScopeId()
        const adoptedMeta: ChatSessionMeta = {
          sessionId: remote.id,
          userId: storageScopeId,
          characterId,
          title: remote.title ?? undefined,
          createdAt: new Date(remote.createdAt).getTime() || now,
          updatedAt: new Date(remote.updatedAt).getTime() || now,
          cloudChatId: remote.id,
        }
        sessionMetas.value[remote.id] = adoptedMeta
        sessionMessages.value[remote.id] = []
        ensureGeneration(remote.id)

        if (!index.value)
          index.value = { userId: storageScopeId, characters: {} }
        const characterIndex = index.value.characters[adoptedMeta.characterId] ?? {
          activeSessionId: '',
          sessions: {},
        }
        characterIndex.sessions[remote.id] = adoptedMeta
        index.value.characters[adoptedMeta.characterId] = characterIndex

        // Snapshot the messages array — without a clone the subsequent
        // pullCloudMessages would mutate the same reference the queued
        // saveSession is about to read, and the IDB write would be
        // last-writer-wins on stale state.
        const adoptedMessagesSnapshot = snapshotMessages(sessionMessages.value[remote.id])
        await enqueuePersist(() => chatSessionsRepo.saveSession(remote.id, {
          meta: adoptedMeta,
          messages: adoptedMessagesSnapshot,
        }))
      }
      if (isStaleEpoch())
        return
      await persistIndex()

      // PATCH failures stay represented by `cloudTitlePending`, so a later
      // reconcile retries them after a reconnect or another sync trigger.
      await Promise.all([...new Set(titleSyncSessions)].map(sessionId => syncPendingSessionTitle(sessionId)))

      // After reconcile, fan out a catch-up pull for every session that has
      // a cloudChatId now (claimed + created + previously-mapped). This
      // closes the window between offline writes on other devices and the
      // moment the WS push begins delivering live updates.
      const cloudMappedIds = Object.values(sessionMetas.value)
        .filter(meta => meta.cloudChatId)
        .map(meta => meta.sessionId)
      await Promise.all(cloudMappedIds.map(sessionId => pullCloudMessages(sessionId)))
      if (isStaleEpoch())
        return

      // Drain pending writes after pull so the local view is fully synced
      // both directions. drainOutbox + drainTombstones are independent so
      // run in parallel; both are best-effort and log their own failures.
      await Promise.all([drainOutbox(), drainTombstones()])
      if (isStaleEpoch())
        return

      cloudSyncReady.value = true
    })().finally(() => {
      if (cloudReconcileTask !== reconcileTask)
        return
      cloudReconcileTask = undefined
      // A second 'open' event fired while we were running — schedule a
      // follow-up so its catch-up window is not lost. Skip if the epoch
      // changed (auth swap teardown will fire the next reconcile itself).
      if (pendingReconcile && !isStaleEpoch()) {
        pendingReconcile = false
        void reconcileCloudSessions()
      }
      else {
        pendingReconcile = false
      }
    })

    cloudReconcileTask = reconcileTask
    return reconcileTask
  }

  /**
   * Lazy WS client + push handler setup. Reentrant; subsequent calls are
   * no-ops while the existing client is open. Called from `initialize` and
   * from the auth `watch`.
   */
  function ensureCloudWsClient() {
    if (!getCloudSyncAccountId()) {
      console.info('[chat-sync] WS skipped: no verified profile-matched account')
      return
    }
    if (!chatSyncEnabled.value) {
      console.info('[chat-sync] WS skipped: chat sync is off on this device')
      return
    }
    if (accountSyncEnabled.value || wsClient)
      return

    console.info('[chat-sync] creating WS client →', SERVER_URL)
    wsClient = createChatWsClient({
      serverUrl: SERVER_URL,
      // Reactive read — see `createChatWsUrlRef` contract.
      getToken: () => authToken.value,
      getAuthMode: () => authMode.value,
      isAuthenticated: () => isAuthenticated.value,
    })

    wsClient.onNewMessages((payload) => {
      const sessionId = findSessionIdByCloudChatId(payload.chatId)
      if (!sessionId) {
        // Not yet mapped — likely a chat created on another device that
        // has not been reconciled here yet. Trigger one to adopt it.
        void reconcileCloudSessions()
        return
      }
      void mergeCloudMessagesIntoSession(sessionId, payload).catch((error) => {
        console.warn('[chat-sync] message merge failed for', sessionId, errorMessageFrom(error))
      })
    })

    wsClient.onStatusChange((status) => {
      if (status === 'open') {
        // Reconcile on every open so reconnects after offline windows
        // trigger a catch-up pullMessages for every mapped session.
        void reconcileCloudSessions()
      }
      else if (status === 'closed' || status === 'idle') {
        cloudSyncReady.value = false
      }
    })

    // VueUse `useWebSocket` makes connect synchronous (it just flips the
    // url-driven autoConnect on); failures surface via the status watcher
    // above and the auto-reconnect loop, not as a rejected promise.
    wsClient.connect()
  }

  function disposeCloudWsClient() {
    cloudReconcileTask = undefined
    cloudMergeTasks.clear()
    clearPendingCloudMessages([...pendingCloudMessageIds, ...ownedCloudThumbnailIds], true)
    pendingReconcile = false
    // Invalidate any in-flight reconcile IIFE so its post-await mutations
    // do not land on the next user's state.
    reconcileEpoch += 1
    if (wsClient) {
      wsClient.destroy()
      wsClient = undefined
    }
    cloudMapper = undefined
  }

  function teardownCloudWsClient() {
    cloudSyncReady.value = false
    disposeCloudWsClient()
  }

  /**
   * Updates cloud sync after the synchronized auth identity changes.
   * Local profile chat history stays intact when signing out; switching to a different account
   * triggers a full profile switch and reload via `useProfilesStore`.
   *
   * Returns the session of the current character. The window that called selects it.
   */
  async function activateCurrentUser(characterId?: string): Promise<string> {
    if (!getCloudSyncAccountId())
      teardownCloudWsClient()

    return ensureCurrentSession(characterId)
  }

  /**
   * Opens or closes the cloud connection after the chat sync switch changes.
   * The synchronization plugin routes this action to the renderer that owns the connection.
   *
   * Each window calls it when it sees the change, and the owner can see the change later than the caller.
   * The call is idempotent, so the call of the owner itself applies the final value.
   */
  async function applySyncPreference() {
    if (!chatSyncEnabled.value || accountSyncEnabled.value) {
      teardownCloudWsClient()
      return
    }

    ensureCloudWsClient()
  }

  /**
   * Resolves the canonical session and starts its persistence consumers.
   * The synchronization plugin routes this action to one renderer.
   */
  async function ensureCurrentSession(characterId?: string): Promise<string> {
    const sessionId = await ensureActiveSessionForCharacter(characterId)
    await refreshOutboxPendingCount()
    await refreshTombstonePendingCount()
    ensureCloudWsClient()
    return sessionId
  }

  /** Wake routing resolves a character's conversation without navigating any window or draft. */
  async function ensureCharacterSession(characterId: string): Promise<string> {
    if (!ready.value || !index.value || index.value.userId !== getStorageScopeId())
      throw new Error('Chat sessions are not ready')
    if (!cards.getCard(characterId))
      throw new Error('The requested character is unavailable')
    const epoch = ensureActiveEpoch
    const key = JSON.stringify([epoch, characterId])
    const existing = characterSessionRequests.get(key)
    if (existing)
      return existing
    const pending = (async () => {
      const sessionId = getCharacterIndex(characterId)?.activeSessionId || await createSession(characterId, { setActive: false })
      if (!await loadSession(sessionId))
        throw new Error('Failed to load the character session')
      if (epoch !== ensureActiveEpoch)
        throw new Error('Account changed during character routing')
      return sessionId
    })()
    characterSessionRequests.set(key, pending)
    try {
      return await pending
    }
    finally {
      if (characterSessionRequests.get(key) === pending)
        characterSessionRequests.delete(key)
    }
  }

  /**
   * Refresh the reactive `outboxPendingCount` from IDB. Called after every
   * enqueue / dequeue / drain so UI banners stay in sync with reality.
   */
  async function refreshOutboxPendingCount() {
    const accountId = getCloudSyncAccountId()
    if (!accountId) {
      outboxPendingCount.value = 0
      return
    }
    const entries = await chatSessionsRepo.getOutbox(accountId)
    outboxPendingCount.value = entries.length
  }

  async function refreshTombstonePendingCount() {
    const accountId = getBoundAccountId()
    if (!accountId) {
      tombstonePendingCount.value = 0
      return
    }
    const ids = await chatSessionsRepo.getTombstones(accountId)
    if (getBoundAccountId() !== accountId)
      return
    tombstonePendingCount.value = ids.length
  }

  async function prepareOutboxMessage(entry: ChatSendOutboxEntry) {
    const mediaIds = await Promise.all((entry.attachments ?? []).map(({ id, ref: assetRef }) =>
      uploadCloudAttachment(id, assetRef, cloudAttachmentOptions),
    ))
    return {
      id: entry.messageId,
      role: entry.role,
      content: entry.content,
      mediaIds,
      replyToMessageId: entry.replyToMessageId,
    }
  }

  /**
   * Ship a single message up to the cloud (eventually).
   *
   * For signed-in users, persist the message and image references in the outbox before delivery.
   * Reconcile or a WebSocket reconnect retries failed sends.
   *
   * Use when:
   * - The chat orchestrator has just appended a user / assistant turn
   *   locally and wants the server to mirror it for cross-device delivery.
   *
   * Expects:
   * - `message.role` is one of the cloud-syncable roles (`user` /
   *   `assistant`). Tool / system / error roles are rejected by
   *   `isCloudSyncableMessage` upstream and should not reach this function.
   * - The session's `cloudChatId` may be undefined at call time (freshly-
   *   minted local session pre-reconcile). The outbox holds the entry
   *   until reconcile binds the cloudChatId, then `drainOutbox` pushes it.
   *
   * Returns:
   * - Waits for the outbox write and any drain it triggers. UI consumers can
   *   watch `outboxPendingCount` to surface "X syncing".
   */
  async function pushMessageToCloud(sessionId: string, message: {
    id: string
    role: CloudSyncableRole
    content: string
    imageRefs?: string[]
    replyToMessageId?: string
  }) {
    const accountId = getCloudSyncAccountId()
    // The account sync finds the message by the mark that its save put on the session.
    if (!accountId || accountSyncEnabled.value)
      return

    const entry = {
      messageId: message.id,
      sessionId,
      cloudChatId: sessionMetas.value[sessionId]?.cloudChatId,
      role: message.role,
      content: message.content,
      imageRefs: message.imageRefs,
      replyToMessageId: message.replyToMessageId,
      attempts: 0,
      queuedAt: Date.now(),
    }
    await enqueuePersist(() => chatSessionsRepo.enqueueOutbox(accountId, entry))
    await refreshOutboxPendingCount()

    // Opportunistic immediate send. Skip if WS not open or cloudChatId not
    // yet bound — drainOutbox will pick it up on the next reconcile.
    if (!wsClient || wsClient.status() !== 'open' || !entry.cloudChatId || getCloudSyncAccountId() !== accountId)
      return
    await drainOutbox()
  }

  /**
   * Drain every outbox entry for the current user via batched
   * `sendMessages` calls (one per session). Idempotent and safe to call
   * concurrently — a single-flight guard collapses overlapping triggers.
   *
   * Drain ordering: entries are grouped by sessionId, sorted by `queuedAt`
   * within each session, and sent in a single batch per session. Server
   * accepts client-supplied message ids so retries are idempotent.
   *
   * Entries whose session has no `cloudChatId` yet are skipped (they will
   * land in the next reconcile pass once create / claim binds the id).
   *
   * Entries hitting `OUTBOX_MAX_ATTEMPTS` stay in the outbox so the user
   * can see them via `outboxPendingCount`. They are NOT dropped silently.
   */
  async function drainOutbox(): Promise<void> {
    outboxDrainRequested = true
    outboxDrainTask ??= (async () => {
      try {
        do {
          outboxDrainRequested = false
          await drainOutboxBatch()
        } while (outboxDrainRequested)
      }
      finally {
        outboxDrainTask = undefined
      }
    })()
    return outboxDrainTask
  }

  async function drainOutboxBatch() {
    const accountId = getCloudSyncAccountId()
    if (!accountId)
      return
    if (!wsClient || wsClient.status() !== 'open')
      return
    const client = wsClient
    const drainEpoch = reconcileEpoch
    const { signal } = sendController
    const isCurrentConnection = () => reconcileEpoch === drainEpoch
      && !signal.aborted
      && getCloudSyncAccountId() === accountId
      && wsClient === client
      && client.status() === 'open'

    const entries = await enqueuePersist(() => chatSessionsRepo.getOutbox(accountId))
    if (entries.length === 0)
      return

    const bySession = new Map<string, ChatSendOutboxEntry[]>()
    for (const entry of entries) {
      if (entry.attempts >= OUTBOX_MAX_ATTEMPTS)
        continue
      const list = bySession.get(entry.sessionId) ?? []
      list.push(entry)
      bySession.set(entry.sessionId, list)
    }

    const succeededIds: string[] = []
    const failedUpdates: Array<Pick<ChatSendOutboxEntry, 'messageId' | 'attempts' | 'lastError'>> = []

    function recordFailures(sessionId: string, failed: ChatSendOutboxEntry[], error: unknown) {
      const lastError = errorMessageFrom(error) ?? 'unknown'
      console.warn('[chat-sync] outbox drain failed for', sessionId, lastError)
      for (const { messageId, attempts } of failed)
        failedUpdates.push({ messageId, attempts: attempts + 1, lastError })
    }

    for (const [sessionId, sessionEntries] of bySession) {
      const cloudChatId = sessionMetas.value[sessionId]?.cloudChatId
      if (!cloudChatId)
        continue
      if (!isCurrentConnection())
        break

      sessionEntries.sort((a, b) => a.queuedAt - b.queuedAt)
      const prepared = await Promise.allSettled(sessionEntries.map(prepareOutboxMessage))
      if (!isCurrentConnection())
        break
      const ready = prepared.flatMap((result, index) => {
        const entry = sessionEntries[index]
        if (result.status === 'fulfilled')
          return [{ entry, message: result.value }]
        recordFailures(sessionId, [entry], result.reason)
        return []
      })
      if (!ready.length)
        continue

      try {
        await client.sendMessages({ chatId: cloudChatId, messages: ready.map(({ message }) => message) })
        succeededIds.push(...ready.map(({ entry }) => entry.messageId))
      }
      catch (error) {
        recordFailures(sessionId, ready.map(({ entry }) => entry), error)
      }
    }

    if (succeededIds.length > 0 || failedUpdates.length > 0) {
      await enqueuePersist(async () => {
        if (signal.aborted)
          return
        if (succeededIds.length > 0)
          await chatSessionsRepo.dequeueOutbox(accountId, succeededIds)
        if (failedUpdates.length > 0)
          await chatSessionsRepo.updateOutboxEntries(accountId, failedUpdates)
      })
    }
    await refreshOutboxPendingCount()
  }

  /**
   * Retry every pending tombstone DELETE for the current user. Called from
   * `reconcileCloudSessions` so a sign-back-in after an offline-delete
   * window finishes the soft-delete server-side instead of leaving the
   * row indefinitely (the local tombstone alone only blocks re-adoption).
   *
   * 404 from the server is treated as success — the row is already gone,
   * we just missed the original response.
   */
  async function drainTombstones(): Promise<void> {
    const accountId = getCloudSyncAccountId()
    if (!accountId)
      return

    const tombstones = await chatSessionsRepo.getTombstones(accountId)
    if (tombstones.length === 0)
      return

    const mapper = getCloudMapper()
    const succeeded: string[] = []
    for (const cloudChatId of tombstones) {
      if (getCloudSyncAccountId() !== accountId)
        break
      try {
        await mapper.deleteChat(cloudChatId)
        succeeded.push(cloudChatId)
      }
      catch (err) {
        const msg = errorMessageFrom(err) ?? ''
        // 404 = server already cleared it, treat as success so the
        // tombstone gets dropped instead of retried forever.
        if (msg.includes('HTTP 404'))
          succeeded.push(cloudChatId)
        else
          console.warn('[chat-sync] tombstone drain failed for', cloudChatId, msg)
      }
    }
    if (succeeded.length > 0)
      await enqueuePersist(() => chatSessionsRepo.removeTombstones(accountId, succeeded))
  }

  function seedWindowCharacterFromSession(sessionId: string) {
    if (!sessionId)
      return
    const [characterId] = characterMembersOf(sessionId)
    if (characterId && cards.getCard(characterId))
      windowCharacter.selectWindowCharacter(characterId)
  }

  /**
   * Stores a change of one session that is not a local edit: the write keeps the time of the session and puts no mark
   * for the account sync on it. `change` gets the latest metadata and returns the new one, or nothing to change nothing.
   */
  async function persistSyncMeta(sessionId: string, change: (meta: ChatSessionMeta) => ChatSessionMeta | undefined) {
    await enqueuePersist(async () => {
      const meta = sessionMetas.value[sessionId]
      const next = meta && change(cloneDeep(toRaw(meta)))
      if (!meta || !next)
        return
      sessionMetas.value[sessionId] = next
      const characterIndex = index.value?.characters[next.characterId]
      if (characterIndex)
        characterIndex.sessions[sessionId] = next
      const stored = await chatSessionsRepo.getSession(sessionId)
      if (stored)
        await chatSessionsRepo.saveSession(sessionId, { meta: next, messages: stored.messages })
      if (index.value)
        await chatSessionsRepo.saveIndex(cloneDeep(index.value))
    })
  }

  /** Puts the session of an account change into the index of its character, and takes it out of another character. */
  function indexSyncedSession(meta: ChatSessionMeta, previousCharacterId: string | undefined) {
    if (!index.value)
      index.value = { userId: getStorageScopeId(), characters: {} }
    if (previousCharacterId && previousCharacterId !== meta.characterId) {
      const previous = index.value.characters[previousCharacterId]
      if (previous) {
        delete previous.sessions[meta.sessionId]
        // The previous character opens another of its sessions next time. An empty id makes it create one.
        if (previous.activeSessionId === meta.sessionId)
          previous.activeSessionId = Object.keys(previous.sessions).find(id => sessionMetas.value[id]) ?? ''
      }
    }
    const characterIndex = index.value.characters[meta.characterId] ?? { activeSessionId: '', sessions: {} }
    characterIndex.sessions[meta.sessionId] = meta
    // A character without an opened session opens the received one, as `createSession` does, so opening the
    // character shows the synced history and creates no second conversation. The window selection stays.
    const characterHasNoSession = characterIndex.activeSessionId !== meta.sessionId && !sessionMetas.value[characterIndex.activeSessionId]
    if (characterHasNoSession && opensByDefault(meta) && !meta.bindings?.length && !meta.recipeId)
      characterIndex.activeSessionId = meta.sessionId
    index.value.characters[meta.characterId] = characterIndex
  }

  /**
   * What the chat part of the account sync reads and writes. Only the window that runs the sync calls it.
   * See `ChatSyncHost` in `libs/chat-sync/sync-kind.ts`.
   */
  const accountSyncHost: ChatSyncHost = {
    redactionSignal: () => sendController.signal,
    // A profile holds the chats of one account only, so each session of this profile belongs to the synced account.
    sessionMetas: () => Object.values(sessionMetas.value),

    async readSession(sessionId) {
      // The saves in the queue finish first, so the record has each message that this window stored.
      return enqueuePersist(async () => {
        const meta = sessionMetas.value[sessionId]
        if (!meta)
          return undefined
        if (loadedSessions.has(sessionId) && !staleSessions.has(sessionId))
          return { meta: cloneDeep(toRaw(meta)), messages: snapshotMessages(sessionMessages.value[sessionId] ?? []) }
        const stored = await chatSessionsRepo.getSession(sessionId)
        return stored ? { meta: cloneDeep(toRaw(meta)), messages: stored.messages } : { meta: cloneDeep(toRaw(meta)), messages: [] }
      })
    },

    async updateSession(sessionId, change: ChatSessionChange) {
      await enqueuePersist(async () => {
        const meta = sessionMetas.value[sessionId]
        const inMemory = loadedSessions.has(sessionId) && !staleSessions.has(sessionId)
        const stored = meta && !inMemory ? await chatSessionsRepo.getSession(sessionId) : undefined
        // No wait from here to the write, so a local edit cannot fall between the read and the write.
        const latest = sessionMetas.value[sessionId]
        const current: ChatSessionRecord | undefined = latest
          ? { meta: cloneDeep(toRaw(latest)), messages: inMemory ? snapshotMessages(sessionMessages.value[sessionId] ?? []) : stored?.messages ?? [] }
          : undefined
        const next = change(current)
        if (!next)
          return

        // A session of this profile has the profile scope as its owner, also when the account sync created it.
        const nextMeta: ChatSessionMeta = { ...next.meta, userId: getStorageScopeId(), summary: summarizeSessionMessages(next.messages) }
        sessionMetas.value[sessionId] = nextMeta
        indexSyncedSession(nextMeta, latest?.characterId)
        if (inMemory || !latest) {
          sessionMessages.value[sessionId] = next.messages
          ensureGeneration(sessionId)
        }
        if (!latest) {
          // A new session of another device. Its messages are complete in this write, so it counts as loaded.
          loadedSessions.add(sessionId)
        }
        await chatSessionsRepo.saveSession(sessionId, { meta: nextMeta, messages: snapshotMessages(next.messages) })
        if (index.value)
          await chatSessionsRepo.saveIndex(cloneDeep(index.value))
      })
    },

    async removeSession(sessionId) {
      await deleteSessions([sessionId], { fromAccount: true })
    },

    async markChanged(sessionId) {
      await persistSyncMeta(sessionId, meta => ({ ...meta, syncDirty: (meta.syncDirty ?? 0) + 1 }))
    },

    async markPushed(sessionId, revision, sentDeletions) {
      await persistSyncMeta(sessionId, (meta) => {
        const next: ChatSessionMeta = { ...meta, cloudChatId: sessionId }
        // A save during the push gave the session a new revision. Its mark stays for the next push.
        if (meta.syncDirty === revision)
          delete next.syncDirty
        // A deletion recorded during the push stays for the next push.
        const sent = new Set(sentDeletions)
        const remaining = (meta.deletedMessageIds ?? []).filter(id => !sent.has(id))
        if (remaining.length > 0)
          next.deletedMessageIds = remaining
        else
          delete next.deletedMessageIds
        const sameDeletions = (next.deletedMessageIds?.length ?? 0) === (meta.deletedMessageIds?.length ?? 0)
        return next.cloudChatId === meta.cloudChatId && next.syncDirty === meta.syncDirty && sameDeletions ? undefined : next
      })
    },

    deletedChatIds: currentUserId => chatSessionsRepo.getTombstones(currentUserId),
    async forgetDeletedChats(currentUserId, chatIds) {
      await enqueuePersist(() => chatSessionsRepo.removeTombstones(currentUserId, chatIds))
      await refreshTombstonePendingCount()
    },
    staysLocal: staysOnDevice,
  }

  /**
   * The count of the local changes that the account sync has not sent. Each window sees it change and asks the window
   * that runs the sync for a run.
   */
  const accountSyncPending = computed(() => {
    if (!accountSyncEnabled.value || !getBoundAccountId())
      return 0
    let pending = tombstonePendingCount.value
    for (const meta of Object.values(sessionMetas.value)) {
      if (!staysOnDevice(meta))
        pending += meta.syncDirty ?? (meta.cloudChatId ? 0 : 1)
    }
    return pending
  })

  // NOTICE:
  // The sync from before kept unsent messages in an outbox and an unsent title in the session.
  // The account sync sends marked sessions, so each such session gets a mark, and the outbox is emptied.
  // Source: docs/ai/adr/2026-12-06-account-sync.md, section 3.
  // Removal condition: the removal of the `account-sync` flag and of the outbox.
  async function adoptUnsentChanges() {
    const accountId = getBoundAccountId()
    if (!accountId)
      return
    const outbox = await chatSessionsRepo.getOutbox(accountId)
    const sessionIds = new Set(outbox.map(entry => entry.sessionId))
    // The sync from before skipped some messages, for example notices and interrupted replies, so the account can
    // lack them although the session has no mark. The first run of the account sync compares each such session once.
    // A push sends only the items whose hash differs, so a session that matches sends nothing.
    const firstAdoption = !await accountSyncRepo.hasAdoptedSessions(accountId)
    for (const meta of Object.values(sessionMetas.value)) {
      if (meta.cloudTitlePending !== undefined || (firstAdoption && meta.cloudChatId && marksForAccountSync(meta)))
        sessionIds.add(meta.sessionId)
    }
    for (const sessionId of sessionIds) {
      await persistSyncMeta(sessionId, ({ cloudTitlePending: _pending, ...meta }) => ({ ...meta, syncDirty: (meta.syncDirty ?? 0) + 1 }))
    }
    if (outbox.length > 0)
      await enqueuePersist(() => chatSessionsRepo.dequeueOutbox(accountId, outbox.map(entry => entry.messageId)))
    if (firstAdoption)
      await accountSyncRepo.saveAdoptedSessions(accountId)
    await refreshOutboxPendingCount()
    await refreshTombstonePendingCount()
  }

  async function initialize() {
    if (ready.value) {
      return
    }
    if (initializePromise) {
      return initializePromise
    }
    initializing.value = true
    initializePromise = (async () => {
      const sessionId = await useChatSessionStore(pinia).ensureCurrentSession(getCurrentCharacterId())
      if (sessionId)
        activeSessionId.value = sessionId
      else
        selectWindowSessionFromIndex()
      seedWindowCharacterFromSession(activeSessionId.value)

      ready.value = true
    })()

    try {
      await initializePromise
    }
    finally {
      initializePromise = null
      initializing.value = false
    }
  }

  function ensureSession(sessionId: string) {
    ensureGeneration(sessionId)
    if (!sessionMessages.value[sessionId] || sessionMessages.value[sessionId].length === 0) {
      replaceSessionMessages(sessionId, [], { persist: false })
    }
  }

  function hasKnownSession(sessionId: string) {
    return !!sessionMetas.value[sessionId]
      || !!Object.values(index.value?.characters ?? {}).some(character => character.sessions[sessionId])
  }

  /** Selects the persisted session for this window without changing synchronized session data. */
  function selectWindowSessionFromIndex() {
    const storageScopeId = getStorageScopeId()
    if (!index.value || index.value.userId !== storageScopeId) {
      activeSessionId.value = ''
      return
    }

    activeSessionId.value = getCharacterIndex(getCurrentCharacterId())?.activeSessionId ?? ''
  }

  /** Stops local runtime consumers without changing synchronized session data. */
  function dispose() {
    disposeCloudWsClient()
  }

  const messages = computed<ChatHistoryItem[]>({
    get: () => {
      if (!activeSessionId.value) {
        return []
      }
      if (!loadedSessions.has(activeSessionId.value) && !sessionMessages.value[activeSessionId.value] && hasKnownSession(activeSessionId.value)) {
        return []
      }
      return sessionMessages.value[activeSessionId.value] ?? []
    },
    set: (value) => {
      if (!activeSessionId.value)
        return
      replaceSessionMessages(activeSessionId.value, value)
    },
  })

  /**
   * Selects and hydrates one conversation only in the current window.
   *
   * Window character selection stays local to this window so switching
   * conversations never moves other windows or swaps the desktop stage pet.
   * See `docs/ai/adr/2026-12-17-character-scoped-runtime-and-window-selection.md`.
   */
  async function setActiveSession(sessionId: string) {
    activeSessionId.value = sessionId

    const [knownCharacterId] = characterMembersOf(sessionId)
    if (knownCharacterId && cards.getCard(knownCharacterId))
      windowCharacter.selectWindowCharacter(knownCharacterId)

    if (!ready.value) {
      if (!hasKnownSession(sessionId))
        ensureSession(sessionId)
      return
    }

    await useChatSessionStore(pinia).loadSession(sessionId)
    if (activeSessionId.value !== sessionId)
      return

    const [characterId] = characterMembersOf(sessionId)
    if (characterId && cards.getCard(characterId))
      windowCharacter.selectWindowCharacter(characterId)
  }

  function applyRemoteSnapshot(snapshot: {
    activeSessionId: string
    sessionMessages: Record<string, ChatHistoryItem[]>
    sessionMetas: Record<string, ChatSessionMeta>
    index?: ChatSessionsIndex | null
  }) {
    activeSessionId.value = snapshot.activeSessionId
    sessionMessages.value = cloneDeep(snapshot.sessionMessages)
    sessionMetas.value = cloneDeep(snapshot.sessionMetas)
    if (snapshot.index !== undefined) {
      index.value = cloneDeep(snapshot.index)
    }
    sessionGenerations.value = Object.fromEntries(
      Object.keys(snapshot.sessionMessages).map(sessionId => [sessionId, sessionGenerations.value[sessionId] ?? 0]),
    )
    loadedSessions.clear()
    staleSessions.clear()
    cloudHydratedSessions.clear()
    for (const sessionId of Object.keys(snapshot.sessionMessages)) {
      loadedSessions.add(sessionId)
    }
  }

  function getSnapshot() {
    return {
      activeSessionId: activeSessionId.value,
      sessionMessages: cloneDeep(sessionMessages.value),
      sessionMetas: cloneDeep(sessionMetas.value),
      index: cloneDeep(index.value),
    }
  }

  function cleanupMessages(sessionId = activeSessionId.value) {
    return clearSessionMessages(sessionId)
  }

  /** Removes every message of a session and rejects its queued sends. Resolves after durable storage. */
  async function clearSessionMessages(sessionId: string) {
    ensureGeneration(sessionId)
    sessionGenerations.value[sessionId] += 1
    const previous = sessionMessages.value[sessionId] ?? []
    recordMessageDeletions(sessionId, previous, [])
    replaceSessionMessages(sessionId, [], { persist: false })
    await persistSession(sessionId)
    await releaseRemovedAssets(sessionId, previous, [])
  }

  function getAllSessions() {
    return cloneDeep(sessionMessages.value)
  }

  async function resetAllSessions() {
    ensureActiveEpoch += 1
    ensureActivePromises.clear()
    const storageScopeId = getStorageScopeId()
    const characterId = getCurrentCharacterId()
    const sessions = new Map<string, TaskContextOwner>()

    if (index.value?.userId === storageScopeId) {
      for (const [indexedCharacterId, character] of Object.entries(index.value.characters)) {
        for (const [sessionId, meta] of Object.entries(character.sessions)) {
          if (meta.sessionId === sessionId && meta.userId === storageScopeId && meta.characterId === indexedCharacterId)
            sessions.set(sessionId, taskContextOwner(meta))
        }
      }
    }

    for (const [sessionId, owner] of sessions)
      await enqueuePersist(() => chatSessionsRepo.deleteSession(sessionId, owner))

    sessionMessages.value = {}
    sessionMetas.value = {}
    sessionGenerations.value = {}
    clearPendingCloudMessages([...pendingCloudMessageIds, ...ownedCloudThumbnailIds], true)
    loadedSessions.clear()
    staleSessions.clear()
    cloudHydratedSessions.clear()
    loadingSessions.clear()

    index.value = {
      userId: storageScopeId,
      characters: {},
    }

    // A device without characters keeps no conversation after the reset.
    if (characterId)
      await createSession(characterId)
  }

  /** Returns the messages of a session. It does not write, because the store can be synchronized from another context. */
  function getSessionMessages(sessionId: string) {
    return sessionMessages.value[sessionId] ?? []
  }

  /** Returns persisted/in-memory messages without creating an unloaded session fallback. */
  function getSessionMessagesIfLoaded(sessionId: string) {
    return sessionMessages.value[sessionId]
  }

  /** Returns the generation of a session. It does not write, for the same reason as `getSessionMessages`. */
  function getSessionGeneration(sessionId: string) {
    return sessionGenerations.value[sessionId] ?? 0
  }

  function bumpSessionGeneration(sessionId: string) {
    ensureGeneration(sessionId)
    sessionGenerations.value[sessionId] += 1
    return sessionGenerations.value[sessionId]
  }

  function getSessionGenerationValue(sessionId?: string) {
    const target = sessionId ?? activeSessionId.value
    return getSessionGeneration(target)
  }

  /**
   * Recovers one external scene without changing any window's selected conversation.
   * An existing root session for the binding keeps its character even when the stage
   * or chat windows switch characters. Only a brand-new binding (or one whose character
   * was deleted) starts a new root session.
   */
  async function ensureBoundSession(binding: string, options?: { characterId?: string }): Promise<string> {
    if (!binding.trim())
      throw new Error('An external session binding must not be empty')
    if (!ready.value)
      await initialize()

    const existing = Object.values(sessionMetas.value)
      .filter(meta => !meta.parentSessionId
        && meta.bindings?.includes(binding)
        && Boolean(cards.getCard(meta.characterId)))
      .sort((left, right) => right.updatedAt - left.updatedAt)[0]
    if (existing) {
      if (!await loadSession(existing.sessionId))
        throw new Error('Failed to recover the bound chat session')
      return existing.sessionId
    }

    const characterId = options?.characterId || activeCardId.value
    // An external input has no character to talk to on a device without characters.
    if (!characterId || !cards.getCard(characterId))
      throw new Error('No character can take this input')

    return createSession(characterId, { setActive: false, bindings: [binding] })
  }

  /**
   * Records the status of the background task that a session runs, in the session record and the index.
   * With `from`, the change applies only while the task is in one of those statuses. The check and the write run in one step after loading, so two changes never overwrite each other.
   *
   * Returns:
   * - Whether the change applied. False when the session is gone, cannot load, or left the expected statuses.
   */
  async function setSessionTask(sessionId: string, change: Partial<ChatSessionTask>, from?: ChatSessionTask['status'][]) {
    if (!sessionMetas.value[sessionId] || !await loadSession(sessionId))
      return false
    const meta = sessionMetas.value[sessionId]
    if (!meta?.task || (from && !from.includes(meta.task.status)))
      return false
    sessionMetas.value[sessionId] = { ...meta, task: { ...meta.task, ...change } }
    await persistSession(sessionId)
    return true
  }

  /**
   * Deletes a hidden session, such as a finished background task.
   * Unlike {@link deleteSession}, it never moves a character's selected conversation and never creates a replacement, because nobody selects a hidden session.
   */
  async function deleteHiddenSession(sessionId: string) {
    const meta = sessionMetas.value[sessionId]
    if (!meta?.hidden || meta.userId !== getStorageScopeId() || meta.sessionId !== sessionId)
      return false
    const owner = taskContextOwner(meta)
    bumpSessionGeneration(sessionId)
    delete sessionMetas.value[sessionId]
    delete sessionMessages.value[sessionId]
    loadedSessions.delete(sessionId)
    staleSessions.delete(sessionId)
    cloudHydratedSessions.delete(sessionId)
    loadingSessions.delete(sessionId)
    const characterIndex = index.value?.characters[meta.characterId]
    if (characterIndex)
      delete characterIndex.sessions[sessionId]
    await enqueuePersist(() => chatSessionsRepo.deleteSession(sessionId, owner))
    await persistIndex()
    return true
  }

  async function forkSession(options: { fromSessionId: string, atIndex?: number, reason?: string, hidden?: boolean }) {
    if (!await loadSession(options.fromSessionId))
      throw new Error('Failed to load the parent chat session')
    const parentMeta = sessionMetas.value[options.fromSessionId]
    const characterId = parentMeta.characterId
    const parentMessages = getSessionMessages(options.fromSessionId)
    const forkIndex = options.atIndex ?? parentMessages.length
    // A message id belongs to one chat of the account, so the copies of a branch get their own ids and reply links.
    const copiedIds = new Map(parentMessages.slice(0, forkIndex).flatMap(message => message.id ? [[message.id, nanoid()] as const] : []))
    const nextMessages = parentMessages.slice(0, forkIndex).map(message => ({
      ...message,
      ...(message.id ? { id: copiedIds.get(message.id) } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: copiedIds.get(message.replyToMessageId) ?? message.replyToMessageId } : {}),
    }))
    // A branch keeps its parent's scene. Recovery never treats it as the scene's root session.
    return await createSession(characterId, {
      setActive: false,
      messages: nextMessages,
      bindings: parentMeta.bindings,
      parentSessionId: options.fromSessionId,
      hidden: options.hidden,
    })
  }

  /**
   * Read only saved messages. Settings can run before the first session opens. Initializing here would select a
   * conversation and start a cloud pull. A preview must do neither, nor move inline assets to the asset store.
   */
  async function listMemoryMessages(include?: (scope: Omit<MemoryMessageSession, 'messages'>) => boolean): Promise<MemoryMessageSession[]> {
    return enqueuePersist(async () => {
      const scope = getStorageScopeId()
      const saved = await chatSessionsRepo.getIndex(scope)
      if (!saved || saved.userId !== scope)
        return []
      const sessions: MemoryMessageSession[] = []
      for (const [persona, character] of Object.entries(saved.characters)) {
        for (const [sessionId, meta] of Object.entries(character.sessions)) {
          if (meta.userId !== scope || meta.sessionId !== sessionId || meta.characterId !== persona)
            continue
          const identity = { sessionId, persona, task: Boolean(meta.recipeId || meta.task) }
          if (include && !include(identity))
            continue
          const messages = await chatSessionsRepo.getSessionMessages(sessionId)
          if (messages?.length)
            sessions.push({ ...identity, messages })
        }
      }
      return sessions
    })
  }

  /**
   * The leader verifies the preview against memory and storage. A changed or missing message cancels the whole batch.
   * An unloaded session stays unloaded, and other windows receive the new summaries and loaded messages together.
   */
  async function applyMemoryRedactions(changes: MemoryRedaction[], erasures?: MemoryErasureCommit): Promise<boolean> {
    if (!changes.length && !erasures)
      return true
    const accountId = getBoundAccountId()
    const batch = cloneDeep(changes)
    const commit = cloneDeep(erasures)
    return enqueuePersist(async () => {
      const current = () => accountId === getBoundAccountId() && batch.every(({ sessionId, before, task, persona }) => {
        const meta = sessionMetas.value[sessionId]
        if (loadingSessions.has(sessionId) || (index.value && !meta))
          return false
        if (meta && ((persona !== undefined && persona !== meta.characterId) || (task !== undefined && task !== Boolean(meta.recipeId || meta.task))))
          return false
        const messages = sessionMessages.value[sessionId]
        return !messages || isEqual(messages, before)
      })
      if (!current())
        return false
      if (batch.length) {
        sendController.abort()
        sendController = new AbortController()
      }
      const records = await chatSessionsRepo.redactMessages(getStorageScopeId(), accountId, batch, ({ meta, messages }) => ({
        ...meta,
        summary: summarizeSessionMessages(messages),
        updatedAt: Date.now(),
        ...(marksForAccountSync(meta) ? { syncDirty: (meta.syncDirty ?? 0) + 1 } : {}),
      }), current, commit)
      if (!records)
        return false

      for (const { meta, messages } of records) {
        const sessionId = meta.sessionId
        const existing = sessionMetas.value[sessionId]
        if (!existing)
          continue
        const updated = { ...existing, summary: meta.summary, updatedAt: meta.updatedAt, syncDirty: meta.syncDirty }
        sessionMetas.value[sessionId] = updated
        const character = index.value?.characters[meta.characterId]
        if (character)
          character.sessions[sessionId] = updated
        if (sessionMessages.value[sessionId])
          replaceSessionMessages(sessionId, messages, { persist: false })
        bumpSessionGeneration(sessionId)
      }
      if (records.length && accountId) {
        await refreshOutboxPendingCount().catch(error => console.warn('[chat-sync] Failed to count pending messages', errorMessageFrom(error)))
        if (!accountSyncEnabled.value && getCloudSyncAccountId() === accountId && wsClient?.status() === 'open')
          void drainOutbox().catch(error => console.warn('[chat-sync] Failed to send edited messages', errorMessageFrom(error)))
      }
      return true
    })
  }

  async function exportSessions(): Promise<ChatSessionsExport> {
    if (!ready.value)
      await initialize()

    if (!index.value) {
      return {
        format: 'chat-sessions-index:v1',
        index: { userId: getStorageScopeId(), characters: {} },
        sessions: {},
      }
    }

    const sessions: Record<string, ChatSessionRecord> = {}
    for (const character of Object.values(index.value.characters)) {
      for (const sessionId of Object.keys(character.sessions)) {
        // An export leaves the device, so it carries the bytes of each image and recording in place of asset references.
        const stored = await chatSessionsRepo.getSession(sessionId)
        if (stored) {
          sessions[sessionId] = { ...stored, messages: await inlineChatAssets(stored.messages) }
          continue
        }
        const meta = sessionMetas.value[sessionId]
        const messages = sessionMessages.value[sessionId]
        if (meta && messages)
          sessions[sessionId] = { meta, messages: await inlineChatAssets(messages) }
      }
    }

    return {
      format: 'chat-sessions-index:v1',
      index: cloneDeep(index.value),
      sessions: cloneDeep(sessions),
    }
  }

  async function importSessions(payload: ChatSessionsExport) {
    index.value = cloneDeep(payload.index)
    sessionMessages.value = {}
    sessionMetas.value = {}
    sessionGenerations.value = {}
    clearPendingCloudMessages([...pendingCloudMessageIds, ...ownedCloudThumbnailIds], true)
    loadedSessions.clear()
    staleSessions.clear()
    cloudHydratedSessions.clear()
    loadingSessions.clear()

    await enqueuePersist(() => chatSessionsRepo.saveIndex(cloneDeep(payload.index)))

    for (const [sessionId, record] of Object.entries(payload.sessions)) {
      record.meta.summary = summarizeSessionMessages(record.messages)
      sessionMetas.value[sessionId] = cloneDeep(record.meta)
      sessionMessages.value[sessionId] = cloneDeep(record.messages)
      ensureGeneration(sessionId)
      await enqueuePersist(() => chatSessionsRepo.saveSession(sessionId, {
        meta: cloneDeep(record.meta),
        messages: cloneDeep(record.messages),
      }))
    }

    // An import replaces every session, so the window that runs it shows the session of the current character.
    const sessionId = await ensureActiveSessionForCharacter()
    if (sessionId)
      activeSessionId.value = sessionId
  }

  let lastActiveSessionMeta: ChatSessionMeta | undefined

  // Session data is synchronized, but selection belongs to this window. If
  // another window deletes the selected session, repair this window locally
  // instead of leaving it pointed at an ID that can no longer hydrate.
  watch([
    activeSessionId,
    () => Object.values(sessionMetas.value),
    () => hasKnownSession(activeSessionId.value),
  ], ([sessionId, metas, isKnown]) => {
    const meta = metas.find(candidate => candidate.sessionId === sessionId)
    if (meta) {
      lastActiveSessionMeta = meta
      return
    }
    if (!sessionId || isKnown)
      return

    const characterId = lastActiveSessionMeta?.sessionId === sessionId
      ? lastActiveSessionMeta.characterId
      : getCurrentCharacterId()
    const fallbackSessionId = defaultSessionOf(characterId)

    if (fallbackSessionId) {
      void setActiveSession(fallbackSessionId)
      return
    }
    if (!characterId || !ready.value || !cards.getCard(characterId))
      return

    // Route recovery to the elected leader so affected followers get a single shared replacement
    // when an account deletion removed the character's last chat while the leader showed another character.
    void useChatSessionStore(pinia).ensureCharacterSession(characterId).then((replacementId) => {
      if (replacementId && activeSessionId.value === sessionId)
        return setActiveSession(replacementId)
    }).catch((error) => {
      console.error('[chat-session] Failed to recover deleted active session:', error)
    })
  })

  // Keep each window on its own character when the stage character changes.
  // Repair this window only when all characters are deleted, this window's
  // character is deleted, or this window had no session yet.
  watch([() => cards.cards, activeCardId], async () => {
    if (!ready.value)
      return

    const currentCharacterId = getCurrentCharacterId()
    if (!currentCharacterId) {
      activeSessionId.value = ''
      windowCharacter.resetWindowCharacter()
      return
    }

    const [openSessionCharacterId] = activeSessionId.value ? characterMembersOf(activeSessionId.value) : []
    if (openSessionCharacterId && cards.getCard(openSessionCharacterId))
      return

    try {
      const sessionId = await useChatSessionStore(pinia).ensureCharacterSession(currentCharacterId)
      if (sessionId) {
        activeSessionId.value = sessionId
        windowCharacter.selectWindowCharacter(currentCharacterId)
      }
    }
    catch (error) {
      console.error('[chat-session] Failed to repair the session for the current window character:', error)
    }
  })

  watch([chatSyncEnabled, accountSyncEnabled], async () => {
    try {
      await useChatSessionStore(pinia).applySyncPreference()
    }
    catch (error) {
      console.error('[chat-session] Failed to apply the chat sync switch:', error)
    }
  })

  // Each renderer observes the synchronized identity. Route the transition to
  // the leader so followers never write synchronized chat state directly.
  watch(userId, async () => {
    try {
      const sessionId = await useChatSessionStore(pinia).activateCurrentUser(getCurrentCharacterId())
      if (sessionId) {
        activeSessionId.value = sessionId
        seedWindowCharacterFromSession(sessionId)
      }
    }
    catch (error) {
      console.error('[chat-session] Failed to activate the current user:', error)
    }
  })

  return {
    isReady,
    initialize,
    dispose,

    activeSessionId,
    messages,

    setActiveSession,
    applyRemoteSnapshot,
    getSnapshot,
    cleanupMessages,
    clearSessionMessages,
    getAllSessions,
    resetAllSessions,

    ensureSession,
    deleteMessage,
    setSessionMessages,
    appendSessionMessage,
    commitUserMessage,
    storeMessage,
    storePartState,
    updateUserMessage,
    replaceSessionHistory,
    settleProvisionalDeletions,
    recordInterruption,
    persistSessionMessages,
    getSessionMessages,
    getSessionMessagesIfLoaded,
    sessionMessages,
    sessionMetas,
    characterMembersOf,
    getSessionGeneration,
    bumpSessionGeneration,
    getSessionGenerationValue,
    // Pinia can synchronize only refs returned by a setup store.
    index,

    forkSession,
    listMemoryMessages,
    applyMemoryRedactions,
    exportSessions,
    importSessions,
    addImportedSessions,
    createSession,
    ensureBoundSession,
    setSessionTask,
    deleteHiddenSession,
    loadSession,
    refreshSession,
    renameSession,
    setSessionPinned,
    setSessionsArchived,
    deleteSession,
    deleteSessions,
    deleteCharacterSessions,
    activateCurrentUser,
    applySyncPreference,
    ensureCurrentSession,
    ensureCharacterSession,

    cloudSyncReady,
    outboxPendingCount,
    tombstonePendingCount,
    pushMessageToCloud,

    accountSyncHost,
    accountSyncPending,
    adoptUnsentChanges,
  }
}, {
  synced: {
    actions: [
      'activateCurrentUser',
      'addImportedSessions',
      'applyMemoryRedactions',
      'applySyncPreference',
      'clearSessionMessages',
      'commitUserMessage',
      'replaceSessionHistory',
      'settleProvisionalDeletions',
      'storeMessage',
      'storePartState',
      'updateUserMessage',
      'recordInterruption',
      'createSession',
      'deleteMessage',
      'deleteSession',
      'deleteSessions',
      'deleteCharacterSessions',
      'ensureCurrentSession',
      'ensureBoundSession',
      'ensureCharacterSession',
      'exportSessions',
      'forkSession',
      'importSessions',
      'loadSession',
      'pushMessageToCloud',
      'refreshSession',
      'renameSession',
      'setSessionPinned',
      'setSessionsArchived',
      'resetAllSessions',
      'setSessionTask',
      'deleteHiddenSession',
    ],
    state: true,
  },
})

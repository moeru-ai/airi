import type { SettingDocumentId } from '@proj-airi/server-sdk-shared/v2'
import type {} from 'pinia-plugin-synced'

import type { SyncEngineReport, SyncFailure, SyncKind, SyncRefusedItem } from '../libs/account-sync'
import type { ChatWsClient } from '../libs/chat-sync'
import type { SyncCategory as SyncSwitch } from './sync-preferences'

import { errorMessageFrom } from '@moeru/std'
import { settingDocumentIds } from '@proj-airi/server-sdk-shared/v2'
import { settingsRuntime } from '@proj-airi/stage-shared/storage'
import { useIntervalFn } from '@vueuse/core'
import { defineStore, getActivePinia, storeToRefs } from 'pinia'
import { computed, effectScope, onScopeDispose, ref, watch } from 'vue'

import { accountSyncRepo, documentMirrorRepo, itemMirrorRepo } from '../database/repos/account-sync.repo'
import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { CHARACTER_CARDS_FEED, CHARACTER_MEMORIES_FEED, createAccountSyncClient, createDocumentCollectionKind, createDocumentSyncKind, createSettingsCollection, SyncEngine, VOICES_FEED } from '../libs/account-sync'
import { createItemMirrorKind, DISPLAY_MODELS_FEED } from '../libs/account-sync/item-mirror'
import { authedFetch } from '../libs/auth-fetch'
import { createChatWsClient } from '../libs/chat-sync'
import { createChatSyncKind } from '../libs/chat-sync/sync-kind'
import { ACCOUNT_SYNC_FLAG } from '../libs/feature-flags'
import { SERVER_URL } from '../libs/server'
import { SyncRunner, watchSyncTriggers } from '../libs/sync-runner'
import { createAccountFilesSyncKind } from './account-files'
import { useAccountVoicesStore } from './account-voices'
import { useAuthStore } from './auth'
import { useChatSessionStore } from './chat/session-store'
import { useDisplayModelCloudStore } from './display-model-cloud'
import { useFeatureFlagsStore } from './feature-flags'
import { useMemoryStore } from './memory'
import { useAiriCardStore } from './modules/airi-card'
import { useProfilesStore } from './profiles'
import { useProviderConfigStore } from './providers/config'
import { useRecipesStore } from './recipes'
import { useSyncPreferencesStore } from './sync-preferences'

/**
 * The sync switch of each setting group. The settings of a character follow the character, and the rest of the
 * settings follow `settings`. A credential of any group follows `secrets` instead.
 * See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`.
 */
const SETTING_GROUP_SWITCHES: Readonly<Record<SettingDocumentId, SyncSwitch>> = {
  preferences: 'settings',
  characters: 'characters',
  providers: 'settings',
}

/** The switch that a setting follows: `secrets` for a credential, otherwise the switch of its group. */
function switchOfSetting(group: SettingDocumentId, secret: boolean): SyncSwitch {
  return secret ? 'secrets' : SETTING_GROUP_SWITCHES[group]
}

/** Without a socket, a change of another device arrives at most this much later. */
const POLL_WITHOUT_SOCKET_MS = 60_000
/** With an open socket, the feed is still read at this interval, in case an event was lost without a later one. */
const POLL_WITH_SOCKET_MS = 10 * 60_000

/**
 * What the interface shows of the account sync.
 *
 * - `off`: nothing syncs: no account, the feature is off, or the user keeps the data on this device.
 * - `idle`: the last run reached the end.
 * - `syncing`: a run is in progress.
 * - `failed`: the last run stopped. `failure` gives the reason, and the runner tries again.
 */
export type AccountSyncState = 'off' | 'idle' | 'syncing' | 'failed'

/**
 * The account sync of this device: one engine for each kind of data, and one status for the interface.
 *
 * The leader window owns the engine and the socket. Each window observes the triggers and reads the status.
 * A run reads the change feed of the account over REST, then sends the local changes in batch requests. The socket
 * delivers each change of another device with its content, and a missed event is read from the feed.
 * See `docs/ai/adr/2026-12-06-account-sync.md`.
 */
export const useAccountSyncStore = defineStore('account-sync', () => {
  const pinia = getActivePinia()
  const auth = useAuthStore()
  const { token: authToken, authMode, isAuthenticated } = storeToRefs(auth)
  const featureFlags = useFeatureFlagsStore()
  const syncPreferences = useSyncPreferencesStore()
  const profilesStore = useProfilesStore()

  // Synchronized state. Only the leader writes it.
  const state = ref<AccountSyncState>('off')
  const failure = ref<SyncFailure>()
  /** The items that the account refused. They stay on this device. */
  const refused = ref<Array<SyncRefusedItem & { kind: string }>>([])
  const lastSyncedAt = ref<number>()
  const socketOpen = ref(false)

  const available = computed(() => featureFlags.isEnabled(ACCOUNT_SYNC_FLAG.key))
  /**
   * The account that the sync runs for. Undefined without an account, while the feature is off, during a sign-in,
   * when a request can carry the token of another account, and when the account is not the account of this profile.
   */
  const ownerId = computed(() => available.value && auth.isAuthenticated && auth.isSessionVerified && profilesStore.canSyncAccount(auth.userId) ? auth.userId : undefined)
  const charactersEnabled = computed(() => syncPreferences.isEnabled('characters'))
  const settingsEnabled = computed(() => syncPreferences.isEnabled('settings'))
  const secretsEnabled = computed(() => syncPreferences.isEnabled('secrets'))
  /** The engine runs while any switch is on. Each kind follows its own switch. */
  const anyEnabled = computed(() => charactersEnabled.value || settingsEnabled.value || secretsEnabled.value)
  /**
   * An account is signed in, and the user has not chosen what syncs on this profile. Nothing syncs, also through the
   * provider routes while the account sync is off, and the sync choice dialog asks. A sign-in from the first-run dialog chooses before it starts, so it never asks there.
   */
  const awaitingChoice = computed(() => auth.isAuthenticated && auth.isSessionVerified && !syncPreferences.chosen)
  /** The local changes that wait for the account. Each window derives it from the synchronized sessions. */
  const pending = computed(() => ownerId.value && charactersEnabled.value ? useChatSessionStore(pinia).accountSyncPending : 0)
  /** Whether a setting syncs now, by its group and its secret mark. */
  function settingSyncs(group: SettingDocumentId, secret: boolean) {
    return syncPreferences.isEnabled(switchOfSetting(group, secret))
  }
  /** The setting groups with at least one setting that syncs now. */
  const settingGroups = computed(() => new Set(settingDocumentIds.filter(group => settingSyncs(group, false) || settingSyncs(group, true))))
  /** Grows with each change of a setting that can sync, so the triggers start a run. */
  const settingChanges = ref(0)

  let engine: SyncEngine | undefined
  let socket: ChatWsClient | undefined
  let socketOwnerId: string | undefined
  let lastRunAt = 0
  let disposed = false
  /** Grows when this window stops leading, so the contexts of its runs stop. Only the leader writes the sync state. */
  let leadership = 0
  /** This window stopped leading. A queued run then does nothing until `synchronize` reaches this window again. */
  let released = false

  function contextOf(userId: string) {
    const sessionVersion = auth.sessionVersion
    const epoch = leadership
    return {
      userId,
      isCurrent: () => !disposed && leadership === epoch && ownerId.value === userId && auth.sessionVersion === sessionVersion && anyEnabled.value,
    }
  }

  function applyReport(report: SyncEngineReport) {
    if (state.value !== report.state)
      state.value = report.state
    if (failure.value !== report.failure)
      failure.value = report.failure
    if (report.kinds) {
      const kinds = Object.entries(report.kinds)
      const nextRefused = kinds.flatMap(([kind, result]) => result.refused.map(item => ({ ...item, kind })))
      // A new array sends a snapshot to each window, so write it only for a change.
      if (JSON.stringify(nextRefused) !== JSON.stringify(refused.value))
        refused.value = nextRefused
    }
    if (report.lastSyncedAt !== undefined)
      lastSyncedAt.value = report.lastSyncedAt
  }

  // `runOnce` is a function declaration, so the runner can name it before its text.
  const runner = new SyncRunner(runOnce, {
    onError: error => console.error('[account-sync] Run failed:', errorMessageFrom(error)),
  })

  /** The kind with the switch that it follows. The engine leaves it out while the switch is off. */
  function followingCharacters(kind: SyncKind): SyncKind {
    return { ...kind, isEnabled: () => charactersEnabled.value }
  }

  /** See {@link followingCharacters}. */
  function followingSettings(kind: SyncKind): SyncKind {
    return { ...kind, isEnabled: () => settingsEnabled.value }
  }

  function ensureEngine() {
    engine ??= new SyncEngine({
      client: createAccountSyncClient({ serverUrl: SERVER_URL, fetch: authedFetch }),
      kinds: [
        followingCharacters(createChatSyncKind({
          host: useChatSessionStore(pinia).accountSyncHost,
          states: accountSyncRepo,
          serverUrl: SERVER_URL,
          fetch: authedFetch,
          isEnabled: () => charactersEnabled.value,
        })),
        // Cards and memories keep their own runs and merge rules. The feed fills their mirrors and starts their runs.
        followingCharacters(createDocumentSyncKind({
          feed: CHARACTER_CARDS_FEED,
          store: documentMirrorRepo,
          onChanged: () => void useAiriCardStore(pinia).synchronizeCards().catch(error => console.warn('[account-sync] The card sync did not start:', errorMessageFrom(error))),
        })),
        followingCharacters(createDocumentSyncKind({
          feed: CHARACTER_MEMORIES_FEED,
          store: documentMirrorRepo,
          onChanged: () => void useMemoryStore(pinia).synchronizeMemories().catch(error => console.warn('[account-sync] The memory sync did not start:', errorMessageFrom(error))),
        })),
        // Voices come only from the market, so the account is their only copy. The store reads the mirror.
        followingCharacters(createDocumentSyncKind({
          feed: VOICES_FEED,
          store: documentMirrorRepo,
          onChanged: () => void useAccountVoicesStore(pinia).load(charactersEnabled.value ? ownerId.value : undefined).catch(error => console.warn('[account-sync] The voices did not load:', errorMessageFrom(error))),
        })),
        // Display models keep their own runs and merge rules, as cards do.
        createItemMirrorKind({
          feed: DISPLAY_MODELS_FEED,
          store: itemMirrorRepo,
          isEnabled: () => charactersEnabled.value,
          // A failed upload or rename waits. Each run of the engine starts the model run, which retries it.
          pending: () => useDisplayModelCloudStore(pinia).accountSyncPending,
          onChanged: () => void useDisplayModelCloudStore(pinia).synchronize().catch(error => console.warn('[account-sync] The model sync did not start:', errorMessageFrom(error))),
        }),
        // Settings and recipes have no run of their own. The engine runs their sync after the feed read. The provider
        // connections and the keys are settings: sealed fields of the `providers` group.
        createDocumentCollectionKind({
          collection: createSettingsCollection({ source: settingsRuntime, groups: () => settingGroups.value, syncs: settingSyncs, isEnabled: () => true }),
          mirror: documentMirrorRepo,
          states: documentSyncRepo,
          serverUrl: SERVER_URL,
          fetch: authedFetch,
          onChanged: () => void runner.request(),
        }),
        followingSettings(createDocumentCollectionKind({
          collection: useRecipesStore(pinia).accountSyncCollection(() => settingsEnabled.value),
          mirror: documentMirrorRepo,
          states: documentSyncRepo,
          serverUrl: SERVER_URL,
          fetch: authedFetch,
          onChanged: () => void runner.request(),
        })),
        // Last, because its push uploads files of many megabytes.
        followingCharacters(createAccountFilesSyncKind({ isEnabled: () => charactersEnabled.value })),
      ],
      loadCursor: accountSyncRepo.getCursor,
      saveCursor: accountSyncRepo.saveCursor,
      loadKinds: accountSyncRepo.getKinds,
      saveKinds: accountSyncRepo.saveKinds,
      report: applyReport,
      onIncomplete: () => void runner.request(),
    })
    return engine
  }

  function closeSocket() {
    socket?.destroy()
    socket = undefined
    socketOwnerId = undefined
    if (socketOpen.value)
      socketOpen.value = false
  }

  /** Opens the socket of the account in this window. It delivers the changes of other devices as they happen. */
  function ensureSocket(userId: string) {
    if (socket && socketOwnerId === userId)
      return
    closeSocket()
    socketOwnerId = userId
    const client = createChatWsClient({
      serverUrl: SERVER_URL,
      getToken: () => authToken.value,
      getAuthMode: () => authMode.value,
      isAuthenticated: () => isAuthenticated.value,
    })
    socket = client

    client.onSyncChanges((event) => {
      if (socket !== client)
        return
      // An event with a gap, or without content, leaves the feed to read.
      void ensureEngine().handleEvent(event, contextOf(userId)).then(upToDate => upToDate ? undefined : runner.request()).catch(error => console.warn('[account-sync] A pushed change was not applied:', errorMessageFrom(error)))
    })
    client.onStatusChange((status) => {
      if (socket !== client)
        return
      const open = status === 'open'
      if (socketOpen.value !== open)
        socketOpen.value = open
      if (!open)
        return
      // The server sends `sync:changes` only to a connection that asks, and each reconnect is a new connection.
      // The run after it reads what the device missed while it had no socket.
      void client.subscribeSync().then(() => runner.request()).catch(error => console.warn('[account-sync] The socket did not subscribe:', errorMessageFrom(error)))
    })
    client.connect()
  }

  async function runOnce() {
    if (released)
      return
    const userId = ownerId.value
    if (!userId || !anyEnabled.value) {
      closeSocket()
      applyReport({ state: 'idle' })
      state.value = 'off'
      return
    }

    // The first sync of an account binds an unbound profile, or reloads into the profile of the account.
    if (!await profilesStore.ensureAccountProfile(userId) || ownerId.value !== userId)
      return

    lastRunAt = Date.now()
    ensureSocket(userId)
    // A settings window can ask for a run before a chat window loaded the sessions.
    if (charactersEnabled.value) {
      const chatSession = useChatSessionStore(pinia)
      await chatSession.initialize()
      await chatSession.adoptUnsentChanges()
    }
    await ensureEngine().run(contextOf(userId))
    // A provider deletion that failed waits in its queue. Each run tries it again. A connection is a credential.
    if (secretsEnabled.value)
      await useProviderConfigStore(pinia).sendQueuedDeletions()
  }

  onScopeDispose(() => {
    disposed = true
    runner.dispose()
    closeSocket()
  })

  /**
   * Stops the runs and the socket of this window when another window becomes the leader. A later `synchronize` reaches
   * the new leader. This window opens its socket again only when it leads again and runs.
   */
  function releaseLeadership() {
    leadership += 1
    released = true
    closeSocket()
  }

  /** Starts a run, or queues one after the run in progress. The plugin routes it to the leader window. */
  async function synchronize() {
    // The plugin calls the action only in the leader, so this window leads again.
    released = false
    await runner.request()
  }

  async function requestRun() {
    try {
      await useAccountSyncStore(pinia).synchronize()
    }
    catch (error) {
      console.error('[account-sync] Failed to request a run:', errorMessageFrom(error))
    }
  }

  let triggers: ReturnType<typeof effectScope> | undefined
  /**
   * Starts the triggers of this window. A second call changes nothing.
   * Each window with chats calls it, and each request goes to the leader.
   */
  function start() {
    if (triggers || disposed)
      return
    triggers = effectScope(true)
    triggers.run(() => {
      // Models read the mirror of the feed, and stop their own timers, while the account sync is on. Providers leave
      // their sync to the settings then.
      watch(available, (attached) => {
        useDisplayModelCloudStore(pinia).attachAccountSync(attached)
        useProviderConfigStore(pinia).attachAccountSync(attached)
      }, { immediate: true })
      // The voices of the account, and none while the character sync is off, as for cards.
      watch([ownerId, charactersEnabled], ([userId, enabled]) => {
        void useAccountVoicesStore(pinia).load(enabled ? userId : undefined).catch(error => console.warn('[account-sync] The voices did not load:', errorMessageFrom(error)))
      }, { immediate: true })
      const chatSession = useChatSessionStore(pinia)
      const recipes = useRecipesStore(pinia)
      // A change of a setting that never syncs starts no run.
      const stopSettings = settingsRuntime.onProfileChange((keys) => {
        const groups: ReadonlySet<string> = settingGroups.value
        const syncs = keys.some((key) => {
          const record = settingsRuntime.getProfileRecord(key)
          // A removed setting has no record. Its removal can sync. A secret syncs sealed.
          return !record || groups.has(record.syncGroup)
        })
        if (syncs)
          settingChanges.value += 1
      })
      onScopeDispose(stopSettings)
      watchSyncTriggers(requestRun, {
        sources: [ownerId, charactersEnabled, settingsEnabled, secretsEnabled, settingGroups],
        changes: () => [chatSession.accountSyncPending, settingChanges.value, recipes.recipes],
      })
      // The poll replaces the socket where no socket opens, and covers a lost event where one is open.
      useIntervalFn(() => {
        if (!ownerId.value || !anyEnabled.value)
          return
        if (Date.now() - lastRunAt >= (socketOpen.value ? POLL_WITH_SOCKET_MS : POLL_WITHOUT_SOCKET_MS))
          void requestRun()
      }, POLL_WITHOUT_SOCKET_MS)
    })
  }
  onScopeDispose(() => triggers?.stop())

  return {
    state,
    failure,
    pending,
    refused,
    lastSyncedAt,
    socketOpen,
    available,
    awaitingChoice,

    start,
    releaseLeadership,
    synchronize,
  }
}, {
  synced: {
    actions: ['synchronize'],
    state: true,
  },
})

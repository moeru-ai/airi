import type { StoreGeneric } from 'pinia'

import type { DataExportAdapter, DataImportAdapter } from '../libs/data-transfer'

import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { clearActiveProfileSettings, purgeLegacyV0Storage } from '@proj-airi/stage-shared/storage'
import { useSettingsScreenAmbientLight } from '@proj-airi/stage-shared/stores/screen-ambient-light'
import { useSettingsLive2d } from '@proj-airi/stage-ui-live2d/composables/live2d'
import { useLive2dParams } from '@proj-airi/stage-ui-live2d/stores/model-parameters'
import { useModelStore } from '@proj-airi/stage-ui-three'
import { pick } from 'es-toolkit'

import * as v from 'valibot'

import { useLive2DMotionMagicSettings } from '../features/motions/live2d'
import { createJsonDataExportAdapter, decodeJsonFile } from '../libs/data-transfer'
import { clearSherpawModelAssets } from '../libs/providers/providers/sherpaw/model-assets'
import { useChatStore } from '../stores/chat'
import { useChatSessionStore } from '../stores/chat/session-store'
import { useDisplayModelsStore } from '../stores/display-models'
import { useMcpStore } from '../stores/mcp'
import { useMemoryStore } from '../stores/memory'
import { useAiriCardStore } from '../stores/modules/airi-card'
import { useConsciousnessStore } from '../stores/modules/consciousness'
import { useConsciousnessSettingsStore } from '../stores/modules/consciousness-settings'
import { useDiscordStore } from '../stores/modules/discord'
import { useFactorioStore } from '../stores/modules/gaming-factorio'
import { useMinecraftStore } from '../stores/modules/gaming-minecraft'
import { useHearingStore } from '../stores/modules/hearing'
import { useHomeAssistantStore } from '../stores/modules/home-assistant'
import { usePhotonStore } from '../stores/modules/photon'
import { useSpeechStore } from '../stores/modules/speech'
import { useWebSearchStore } from '../stores/modules/web-search'
import { useOnboardingStore } from '../stores/onboarding'
import { useProfilesStore } from '../stores/profiles'
import { useProviderStore } from '../stores/providers/provider'
import { useRecipesStore } from '../stores/recipes'
import { useSettings, useSettingsAudioDevice } from '../stores/settings'
import { useTrashStore } from '../stores/trash'
import { useVoiceprintStore } from '../stores/voiceprint'
import { memoryForImport, moduleSettingsSchema, moduleSettingsSchemas } from './data-maintenance-schemas'

interface StoreStateOwner {
  state: () => Record<string, unknown>
  restore: (state: unknown) => void | Promise<void | (() => Promise<void>)>
}

interface SettingsRollback {
  settings: Blob
  undoMemory?: () => Promise<void>
}

type StoreBundleSchema = typeof moduleSettingsSchema
type ExportStoreBundle = Record<string, Record<string, unknown>>
type ValidatedStoreBundle = Record<string, Record<string, unknown>>

const serializedStoreStateSchema = v.pipe(
  v.unknown(),
  v.stringifyJson({
    replacer: (_key, value) => {
      if (value instanceof Map)
        return [...value.entries()]
      if (value instanceof Set)
        return [...value.values()]
      return value
    },
  }),
  v.parseJson(),
  v.record(v.string(), v.unknown()),
)

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function moduleBundleContainsSensitiveData(bundle: ExportStoreBundle): boolean {
  if (Array.isArray(bundle.memory?.entries) && bundle.memory.entries.length > 0)
    return true

  return [
    bundle.webSearch?.apiKey,
    bundle.discord?.token,
  ].some(isNonEmptyString)
}

// A settings file carries source IDs, but cannot attest to words spoken in another chat.
// Only the in-memory rollback snapshot keeps the original quotes.
function portableSettings(bundle: ExportStoreBundle): ExportStoreBundle {
  const memory = v.parse(moduleSettingsSchemas.memory, bundle.memory)
  for (const entry of memory.entries) {
    for (const revision of [entry, ...(entry.history ?? [])]) {
      if (revision.source)
        delete revision.source.quote
      if (revision.requestSource)
        delete revision.requestSource.quote
    }
  }
  return { ...bundle, memory }
}

/**
 * Uses declared backup fields for capture, including writable computed settings outside Pinia state.
 *
 * @param store - Concrete TStore that supplies every field declared by TSchema.
 * @param schema - TSchema that selects the backup fields.
 */
function bindStoreFromSchema<
  TSchema extends v.StrictObjectSchema<v.ObjectEntries, undefined>,
  TStore extends StoreGeneric & Record<keyof TSchema['entries'], unknown>,
>(store: TStore, schema: TSchema) {
  return {
    state: () => pick<TStore, keyof TSchema['entries']>(store, v.keyof(schema).options),
    restore: (state: unknown) => store.$patch(current => Object.assign(current, state)),
  }
}

async function restoreStoreBundle(bundle: ValidatedStoreBundle, owners: Record<string, StoreStateOwner>): Promise<void> {
  for (const [key, owner] of Object.entries(owners)) {
    await owner.restore(bundle[key])
  }
}

export function useDataMaintenance() {
  const chatStore = useChatSessionStore()
  const chatOrchestrator = useChatStore()
  const displayModelsStore = useDisplayModelsStore()
  const providersStore = useProviderStore()
  const settingsStore = useSettings()
  const audioSettingsStore = useSettingsAudioDevice()
  const live2dParamsStore = useLive2dParams()
  const live2dSettingsStore = useSettingsLive2d()
  const live2dMagicSettingsStore = useLive2DMotionMagicSettings()
  const screenAmbientLightSettingsStore = useSettingsScreenAmbientLight()
  const threeStore = useModelStore()
  const hearingStore = useHearingStore()
  const homeAssistantStore = useHomeAssistantStore()
  const speechStore = useSpeechStore()
  const consciousnessStore = useConsciousnessStore()
  const consciousnessSettingsStore = useConsciousnessSettingsStore()
  const webSearchStore = useWebSearchStore()
  const discordStore = useDiscordStore()
  const photonStore = usePhotonStore()
  const factorioStore = useFactorioStore()
  const minecraftStore = useMinecraftStore()
  const mcpStore = useMcpStore()
  const onboardingStore = useOnboardingStore()
  const profilesStore = useProfilesStore()
  const airiCardStore = useAiriCardStore()
  const memoryStore = useMemoryStore()
  const recipesStore = useRecipesStore()
  const voiceprintStore = useVoiceprintStore()
  const trashStore = useTrashStore()

  async function deleteAllModels() {
    await displayModelsStore.resetDisplayModels()
    await settingsStore.updateStageModel()
  }

  async function resetProvidersSettings() {
    await providersStore.resetProviderSettings()
    await airiCardStore.clearUnavailableProviderSelections()
    await hearingStore.clearUnavailableProviderSelection()
  }

  /** Attempts every independent reset and reports the first failure only after all operations settle. */
  async function resetModulesSettings() {
    // Schedule each reset separately so both synchronous errors and rejected
    // leader RPCs leave the other modules free to finish their cleanup.
    const results = await Promise.allSettled([
      () => hearingStore.resetState(),
      () => homeAssistantStore.resetState(),
      () => speechStore.resetState(),
      () => consciousnessStore.resetState(),
      () => consciousnessSettingsStore.resetState(),
      () => webSearchStore.resetState(),
      () => discordStore.resetState(),
      () => photonStore.resetState(),
      () => factorioStore.resetState(),
      () => minecraftStore.resetState(),
      // Memories and recipes hold what the character learned about the owner.
      () => memoryStore.resetState(),
      () => recipesStore.resetState(),
    ].map(reset => Promise.resolve().then(reset)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure)
      throw failure.reason
  }

  async function deleteAllChatSessions() {
    await chatOrchestrator.cancelPendingSends()
    await chatStore.resetAllSessions()
  }

  async function resetSettingsState() {
    await settingsStore.resetState()
    audioSettingsStore.resetState()
    live2dParamsStore.resetState()
    live2dSettingsStore.resetState()
    live2dMagicSettingsStore.resetState()
    screenAmbientLightSettingsStore.resetState()
    threeStore.resetModelStore()
    mcpStore.resetState()
    await onboardingStore.resetSetupState()
    airiCardStore.resetState()
  }

  async function deleteAllData() {
    // The voiceprints identify people. Remove them first, so a failed cleanup step below cannot keep them.
    voiceprintStore.removeAll()
    await deleteAllModels()
    await resetProvidersSettings()
    await resetModulesSettings()
    await deleteAllChatSessions()
    await resetSettingsState()
    await trashStore.resetState()
    await clearSherpawModelAssets()
    await clearActiveProfileSettings()
    await profilesStore.resetAllProfiles()
    // The records of the earlier storage layout stay after the upgrade. They hold the same chats, cards, and API keys.
    await purgeLegacyV0Storage()
  }

  async function resetDesktopApplicationState() {
    if (!isStageTamagotchi())
      return

    await resetSettingsState()
    await resetModulesSettings()
  }

  const moduleSettingsOwners = {
    hearing: bindStoreFromSchema(hearingStore, moduleSettingsSchemas.hearing),
    homeAssistant: {
      ...bindStoreFromSchema(homeAssistantStore, moduleSettingsSchemas.homeAssistant),
      restore: (state) => {
        const settings = state as v.InferOutput<typeof moduleSettingsSchemas.homeAssistant>
        homeAssistantStore.exposureMode = settings.exposureMode
        homeAssistantStore.$patch({
          enabled: settings.enabled,
          allowedEntities: settings.allowedEntities,
          deniedEntities: settings.deniedEntities,
        })
      },
    },
    speech: bindStoreFromSchema(speechStore, moduleSettingsSchemas.speech),
    consciousness: bindStoreFromSchema(consciousnessStore, moduleSettingsSchemas.consciousness),
    consciousnessSettings: {
      ...bindStoreFromSchema(consciousnessSettingsStore, moduleSettingsSchemas.consciousnessSettings),
      restore: async (state) => {
        const settings = state as v.InferOutput<typeof moduleSettingsSchemas.consciousnessSettings>
        await consciousnessSettingsStore.setReasoning(settings.reasoning)
        await consciousnessSettingsStore.setReasoningLevels(settings.reasoningLevels)
        await consciousnessSettingsStore.setTemperatureEnabled(settings.temperatureEnabled)
        await consciousnessSettingsStore.setTopPEnabled(settings.topPEnabled)
      },
    },
    webSearch: bindStoreFromSchema(webSearchStore, moduleSettingsSchemas.webSearch),
    discord: bindStoreFromSchema(discordStore, moduleSettingsSchemas.discord),
    factorio: bindStoreFromSchema(factorioStore, moduleSettingsSchemas.factorio),
    // An old file also carries `proposalsEnabled`, which nothing reads. See `recipesStateSchema`.
    recipes: {
      state: () => ({ recipes: recipesStore.recipes }),
      restore: (state) => {
        const { recipes } = state as v.InferOutput<typeof moduleSettingsSchemas.recipes>
        recipesStore.$patch((current: object) => Object.assign(current, { recipes }))
      },
    },
    memory: {
      // The repository keeps pending erasures across restore. Their contents must never enter a snapshot.
      state: () => ({ enabled: memoryStore.enabled, entries: memoryStore.allEntries.filter(entry => !entry.erasurePending) }),
      restore: state => memoryStore.restoreState(state as v.InferOutput<typeof moduleSettingsSchemas.memory>),
    },
  } satisfies Record<keyof typeof moduleSettingsSchemas, StoreStateOwner>

  function createStoreExportAdapter(
    schema: StoreBundleSchema,
    owners: Record<string, StoreStateOwner>,
    containsSensitiveInformation?: (bundle: ExportStoreBundle) => boolean,
  ): DataExportAdapter<ExportStoreBundle> {
    const read = async () => {
      await memoryStore.ready()
      return Object.fromEntries(Object.entries(owners).map(([key, owner]) => [key, v.parse(serializedStoreStateSchema, owner.state())]))
    }
    const format = schema.entries.format.literal
    const adapter = createJsonDataExportAdapter(format, read, containsSensitiveInformation)
    return {
      ...adapter,
      encode: async (data, onProgress) => {
        v.parse(schema, { format, version: 1, data })
        return adapter.encode(data, onProgress)
      },
    }
  }

  function createModuleSettingsExportAdapter() {
    const adapter = createStoreExportAdapter(moduleSettingsSchema, moduleSettingsOwners, moduleBundleContainsSensitiveData)
    return { ...adapter, read: async () => portableSettings(await adapter.read()) }
  }

  function createModuleSettingsImportAdapter(): DataImportAdapter<ValidatedStoreBundle, unknown, SettingsRollback> {
    const { memory, ...otherOwners } = moduleSettingsOwners
    const exporter = createStoreExportAdapter(moduleSettingsSchema, moduleSettingsOwners)
    // Each validated bundle belongs to one import, even when two imports share this adapter.
    const snapshots = new WeakMap<ValidatedStoreBundle, SettingsRollback>()
    const applySettings = async (bundle: ValidatedStoreBundle) => {
      await restoreStoreBundle(bundle, otherOwners)
      discordStore.saveSettings()
      factorioStore.saveSettings()
    }

    return {
      decode: decodeJsonFile,
      validate: async value => portableSettings(v.parse(moduleSettingsSchema, value).data),
      async apply(bundle) {
        const snapshot = snapshots.get(bundle)
        snapshots.delete(bundle)
        await memoryStore.ready()
        const entries = memoryForImport(bundle.memory, memoryStore.allEntries)
        await applySettings(bundle)
        const undo = await memory.restore(entries)
        if (snapshot)
          snapshot.undoMemory = undo
      },
      rollback: {
        capture: async (bundle, onProgress) => {
          const snapshot = { settings: await exporter.encode(await exporter.read(), onProgress) }
          snapshots.set(bundle, snapshot)
          return snapshot
        },
        restore: async (snapshot) => {
          // A failed import cannot replay an old snapshot over a concurrent edit or erasure.
          await snapshot.undoMemory?.()
          const file = new File([snapshot.settings], 'settings-rollback.json', { type: 'application/json' })
          const previous = v.parse(moduleSettingsSchema, await decodeJsonFile(file)).data
          await applySettings(previous)
        },
      },
    }
  }

  return {
    deleteAllModels,
    resetProvidersSettings,
    resetModulesSettings,
    deleteAllChatSessions,
    createModuleSettingsExportAdapter,
    createModuleSettingsImportAdapter,
    deleteAllData,
    resetDesktopApplicationState,
  }
}

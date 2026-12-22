export {
  ANTI_FOUC_STORAGE_KEYS,
  type AntiFoucMirrorKey,
  clearAntiFoucMirrors,
  writeAntiFoucMirror,
} from './anti-fouc'

export {
  bootstrapClientStorage,
  type BootstrapClientStorageResult,
  flushAllClientStorage,
  resetClientStorageForTesting,
  resetClientStorageMemoryForTesting,
} from './bootstrap'

export {
  BLOB_KEY_PREFIXES,
  BLOBS_DB_NAME,
  BLOBS_STORES,
  BlobsDatabase,
  blobsDatabase,
  CLIENT_STORAGE_SCHEMA_VERSION,
  closeAllClientDatabases,
  closeClientDatabase,
  deleteIndexedDatabaseByName,
  deleteProfileDatabase,
  DEVICE_DB_NAME,
  DEVICE_STORES,
  DeviceDatabase,
  deviceDatabase,
  type DeviceSettingRecord,
  generateProfileId,
  type IdValueRow,
  isIndexedDbAvailable,
  type KeyValueRow,
  listDatabaseNames,
  type LocalProfile,
  PROFILE_STORES,
  ProfileDatabase,
  profileDatabase,
  profileDatabaseName,
  type ProfileStoreName,
  type SettingRecord,
  type StoredCharacterRow,
  type StoredToolCardRow,
} from './client-db'

export {
  clearCachedCharacters,
  flushEntityCacheWrites,
  hydrateEntityCaches,
  putCachedToolCard,
  readCachedCharactersMap,
  readCachedToolCards,
  readDeletedCharacterIds,
  resetEntityCaches,
  seedCachedCharacters,
  seedCachedToolCards,
  useProfileCharactersRef,
  writeCachedCharactersMap,
  writeCachedToolCards,
} from './entity-cache'

export {
  type LegacyChatIndex,
  type LegacyLocalPlan,
  type LegacyRecipeStatePlan,
  type LegacyRow,
  mergeLegacyChatIndexes,
  planLegacyLocalStore,
  planLegacyRecipeState,
  PROFILE_CHAT_SCOPE_ID,
} from './legacy-v0-plan'

export { legacyV0SettingTarget, type LegacyV0SettingTarget } from './legacy-v0-settings'

export {
  type LegacyDesktopArtistryConfig,
  migrateV0ToV1,
  parseLegacyLocalStorageValue,
  purgeLegacyV0Storage,
  SCHEMA_VERSION_KEY,
  V0_MIGRATED_AT_KEY,
  type V0MigrationOptions,
  type V0MigrationResult,
} from './migrator'

export {
  type PersistentStorageState,
  requestPersistentStorage,
  schedulePersistentStorageRequest,
} from './persistence'

export {
  ACTIVE_PROFILE_SETTING_KEY,
  createLocalProfile,
  DEFAULT_PROFILE_DISPLAY_NAME,
  deleteLocalProfile,
  getBootLocalProfile,
  getBootProfileId,
  getLocalProfileByAccountId,
  getLocalProfileById,
  getStoredActiveProfileId,
  hydrateProfilesFromDevice,
  isActiveProfileStale,
  listLocalProfiles,
  onProfilesExternalChange,
  type ProfileReconcileResult,
  type ProfileReloadHandler,
  reconcileAccountProfile,
  registerProfileReloadHandler,
  renameLocalProfile,
  resetAllLocalProfiles,
  resetProfilesMemoryForTesting,
  setActiveLocalProfile,
  triggerProfileReload,
} from './profiles'

export { rawLocalStorage } from './raw-local-storage'

export {
  ConflictingSettingError,
  defineDeviceSetting,
  defineDeviceSettingFamily,
  defineProfileSetting,
  defineProfileSettingFamily,
  type DeviceSettingDefinition,
  deviceSettingDefinition,
  findProfileSettingDefinition,
  type ProfileSettingDefinition,
  profileSettingDefinition,
  type ProfileSettingOptions,
  type SettingDefinition,
  type SettingEntrySync,
  type SettingsSyncGroup,
  UndeclaredSettingError,
} from './settings-registry'

export {
  ackSyncedProfileSetting,
  activeDisplayModelForSettings,
  applyRemoteProfileSetting,
  clearActiveProfileSettings,
  deleteDeviceSetting,
  type DisplayModelSettingsScope,
  flushClientStorageWrites,
  getActiveSettingsProfileId,
  getDeviceSettingRecord,
  getDeviceSettingValue,
  getProfileSettingRecord,
  getProfileSettingValue,
  hydrateSettingsRuntime,
  listDirtyProfileSettings,
  listProfileSettingsByNamespace,
  modelScopedSettingKey,
  removeDisplayModelSettings,
  removeProfileSettingPrefix,
  resetModelScopedSettingsForTesting,
  resetSettingsRuntimeCache,
  seedDeviceSetting,
  seedProfileSetting,
  setActiveDisplayModelForSettings,
  setDeviceSettingValue,
  setProfileSettingValue,
  type SettingComposableOptions,
  SettingsRuntime,
  settingsRuntime,
  softDeleteProfileSetting,
  useDeviceSetting,
  useModelScopedSetting,
  useProfileSetting,
} from './settings-runtime'

export {
  type OnVersionedSettingMismatchAction,
  type OnVersionedSettingMismatchKeep,
  type OnVersionedSettingMismatchReset,
  useVersionedDeviceSetting,
  useVersionedProfileSetting,
  type VersionedSettingEnvelope,
  type VersionedSettingOptions,
} from './versioned-setting'

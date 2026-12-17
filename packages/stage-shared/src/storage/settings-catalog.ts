export type ProfileSettingsNamespace
  = | 'preferences'
    | 'connections'
    | 'defaults'
    | 'modelSettings'
    | 'sync'

export type DeviceSettingsNamespace
  = | 'meta'
    | 'audio'
    | 'render'
    | 'ambient-light'
    | 'layout'
    | 'integrations'
    | 'voiceprint'
    | 'telemetry'
    | 'developer'
    | 'permissions'

export type SettingsSyncGroup = 'preferences' | 'providers' | 'characters' | 'none'

export interface ProfileSettingDescriptor {
  scope: 'profile'
  key: string
  namespace: ProfileSettingsNamespace
  syncGroup: SettingsSyncGroup
  secret: boolean
  legacyKey?: string
  antiFoucKey?: 'vueuse-color-scheme' | 'settings/theme/colors/hue' | 'settings/language'
}

export interface DeviceSettingDescriptor {
  scope: 'device'
  key: string
  namespace: DeviceSettingsNamespace
  legacyKey?: string
}

export type SettingDescriptor = ProfileSettingDescriptor | DeviceSettingDescriptor

/**
 * Canonical catalog of profile settings.
 * Drives `useProfileSetting`, `v0 -> v1` migration from legacy `localStorage`, and sync group routing.
 */
export const PROFILE_SETTINGS_CATALOG: readonly ProfileSettingDescriptor[] = [
  // Preferences
  { scope: 'profile', key: 'preferences/language', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/language', antiFoucKey: 'settings/language' },
  { scope: 'profile', key: 'preferences/theme.color-scheme', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'vueuse-color-scheme', antiFoucKey: 'vueuse-color-scheme' },
  { scope: 'profile', key: 'preferences/theme.hue', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/theme/colors/hue', antiFoucKey: 'settings/theme/colors/hue' },
  { scope: 'profile', key: 'preferences/theme.hue-dynamic', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/theme/colors/hue-dynamic' },
  { scope: 'profile', key: 'preferences/theme.background.gallery-active', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/theme/background/gallery-active' },
  { scope: 'profile', key: 'preferences/theme.background.gallery-options', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/theme/background/gallery-options' },
  { scope: 'profile', key: 'preferences/theme.background.sampled-color', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/theme/background/sampled-color' },
  { scope: 'profile', key: 'preferences/chat.send-mode', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'ui/chat/settings/send-mode' },
  { scope: 'profile', key: 'preferences/chat.voice-mode', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'ui/chat/voice-mode' },
  { scope: 'profile', key: 'preferences/chat.composer-voice-mode', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'ui/chat/composer-voice-mode' },
  { scope: 'profile', key: 'preferences/memory.enabled', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'memory/enabled' },
  { scope: 'profile', key: 'preferences/stickers.enabled', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/stickers/enabled' },
  { scope: 'profile', key: 'preferences/stickers.frequency', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/stickers/frequency' },
  { scope: 'profile', key: 'preferences/tool-cards.enabled', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/tool-cards/enabled' },
  { scope: 'profile', key: 'preferences/tool-cards.reply-cards', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/tool-cards/reply-cards' },
  { scope: 'profile', key: 'preferences/tool-cards.reply-card-frequency', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/tool-cards/reply-card-frequency' },
  { scope: 'profile', key: 'preferences/tool-cards.ask-questions', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/tool-cards/ask-questions' },
  { scope: 'profile', key: 'preferences/wake-words.pronunciation-owners', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'settings/voice/pronunciation-owners' },
  { scope: 'profile', key: 'preferences/onboarding.steps', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'onboarding/steps' },
  { scope: 'profile', key: 'preferences/onboarding.legacy-completed', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'onboarding/completed' },
  { scope: 'profile', key: 'preferences/onboarding.legacy-skipped', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'onboarding/skipped' },
  { scope: 'profile', key: 'preferences/announcements.seen-ids', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'airi:announcements:seen-ids' },
  { scope: 'profile', key: 'preferences/announcements.dismissed-auto-open-ids', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'airi:announcements:dismissed-auto-open-ids' },
  { scope: 'profile', key: 'preferences/checkin.claimed-day', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'airi:daily-checkin:claimed-day' },
  { scope: 'profile', key: 'preferences/checkin.notice-muted', namespace: 'preferences', syncGroup: 'preferences', secret: false, legacyKey: 'airi:daily-checkin:notice-muted' },
  { scope: 'profile', key: 'preferences/chat-migration.batches', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'chat-migration/batches' },
  { scope: 'profile', key: 'preferences/card.active-id', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'airi-card-active-id' },
  { scope: 'profile', key: 'preferences/card.starter-seed', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'airi-card-starter-seed' },
  { scope: 'profile', key: 'preferences/card.starter-created', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'airi-card-starter-created' },
  { scope: 'profile', key: 'preferences/card.trash-held', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'airi-card-trash-held' },
  { scope: 'profile', key: 'preferences/stage.legacy-model', namespace: 'preferences', syncGroup: 'none', secret: false, legacyKey: 'settings/stage/model' },
  { scope: 'profile', key: 'defaults/legacy-module-defaults', namespace: 'defaults', syncGroup: 'none', secret: false, legacyKey: 'airi-card-module-defaults' },

  // Connections & third-party credentials
  { scope: 'profile', key: 'connections/providers.configured', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'settings/providers/configured' },
  { scope: 'profile', key: 'connections/providers.added', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'settings/providers/added' },
  { scope: 'profile', key: 'connections/providers.pending-deletes', namespace: 'connections', syncGroup: 'none', secret: false, legacyKey: 'settings/providers/pending-deletes' },
  { scope: 'profile', key: 'connections/providers.legacy-credentials', namespace: 'connections', syncGroup: 'none', secret: true, legacyKey: 'settings/credentials/providers' },
  { scope: 'profile', key: 'connections/artistry.provider', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-provider' },
  { scope: 'profile', key: 'connections/artistry.model', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-model' },
  { scope: 'profile', key: 'connections/artistry.prompt-prefix', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'artistry-prompt-prefix' },
  { scope: 'profile', key: 'connections/artistry.nanobanana-api-key', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'artistry-nanobanana-api-key' },
  { scope: 'profile', key: 'connections/artistry.nanobanana-model', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-nanobanana-model' },
  { scope: 'profile', key: 'connections/artistry.nanobanana-resolution', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-nanobanana-resolution' },
  { scope: 'profile', key: 'connections/artistry.replicate-api-key', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'artistry-replicate-api-key' },
  { scope: 'profile', key: 'connections/artistry.replicate-default-model', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-replicate-default-model' },
  { scope: 'profile', key: 'connections/artistry.replicate-aspect-ratio', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-replicate-aspect-ratio' },
  { scope: 'profile', key: 'connections/artistry.replicate-inference-steps', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-replicate-inference-steps' },
  { scope: 'profile', key: 'connections/artistry.comfyui-active-workflow', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'artistry-comfyui-active-workflow' },
  { scope: 'profile', key: 'connections/artistry.comfyui-saved-workflows', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'artistry-comfyui-saved-workflows' },
  { scope: 'profile', key: 'connections/artistry.provider-options', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'artistry-provider-options' },
  { scope: 'profile', key: 'connections/web-search.enabled', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'settings/web-search/enabled' },
  { scope: 'profile', key: 'connections/web-search.provider', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'settings/web-search/provider' },
  { scope: 'profile', key: 'connections/web-search.api-key', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'settings/web-search/api-key' },
  { scope: 'profile', key: 'connections/web-search.deepseek-api-key', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'settings/web-search/deepseek-api-key' },
  { scope: 'profile', key: 'connections/discord.enabled', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'settings/discord/enabled' },
  { scope: 'profile', key: 'connections/discord.token', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'settings/discord/token' },
  { scope: 'profile', key: 'connections/photon.enabled', namespace: 'connections', syncGroup: 'preferences', secret: false, legacyKey: 'settings/photon/enabled' },
  { scope: 'profile', key: 'connections/photon.project-id', namespace: 'connections', syncGroup: 'providers', secret: false, legacyKey: 'settings/photon/project-id' },
  { scope: 'profile', key: 'connections/photon.api-key', namespace: 'connections', syncGroup: 'providers', secret: true, legacyKey: 'settings/photon/api-key' },

  // Default model selections & parameters
  { scope: 'profile', key: 'defaults/consciousness.active-provider', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/consciousness/active-provider' },
  { scope: 'profile', key: 'defaults/consciousness.active-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/consciousness/active-model' },
  { scope: 'profile', key: 'defaults/consciousness.active-custom-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/consciousness/active-custom-model' },
  { scope: 'profile', key: 'defaults/consciousness.active-temperature', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/consciousness/active-temperature' },
  { scope: 'profile', key: 'defaults/consciousness.active-top-p', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/consciousness/active-top-p' },
  { scope: 'profile', key: 'defaults/speech.enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/enabled' },
  { scope: 'profile', key: 'defaults/speech.active-provider', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/active-provider' },
  { scope: 'profile', key: 'defaults/speech.active-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/active-model' },
  { scope: 'profile', key: 'defaults/speech.voice', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/voice' },
  { scope: 'profile', key: 'defaults/speech.pitch', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/pitch' },
  { scope: 'profile', key: 'defaults/speech.rate', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/rate' },
  { scope: 'profile', key: 'defaults/speech.ssml-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/speech/ssml-enabled' },
  { scope: 'profile', key: 'defaults/hearing.enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/enabled' },
  { scope: 'profile', key: 'defaults/hearing.active-provider', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/active-provider' },
  { scope: 'profile', key: 'defaults/hearing.active-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/active-model' },
  { scope: 'profile', key: 'defaults/hearing.active-custom-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/active-custom-model' },
  { scope: 'profile', key: 'defaults/hearing.input-mode', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/input-mode' },
  { scope: 'profile', key: 'defaults/hearing.auto-send-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/auto-send-enabled' },
  { scope: 'profile', key: 'defaults/hearing.auto-send-delay', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/auto-send-delay' },
  { scope: 'profile', key: 'defaults/hearing.confidence-threshold', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/confidence-threshold' },
  { scope: 'profile', key: 'defaults/hearing.end-judge-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/end-judge-enabled' },
  { scope: 'profile', key: 'defaults/hearing.rephrase-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/rephrase-enabled' },
  { scope: 'profile', key: 'defaults/hearing.rephrase-provider', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/rephrase-provider' },
  { scope: 'profile', key: 'defaults/hearing.rephrase-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/rephrase-model' },
  { scope: 'profile', key: 'defaults/hearing.speaker-recognition-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/hearing/speaker-recognition-enabled' },
  { scope: 'profile', key: 'defaults/vision.enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/enabled' },
  { scope: 'profile', key: 'defaults/vision.active-provider', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/active-provider' },
  { scope: 'profile', key: 'defaults/vision.active-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/active-model' },
  { scope: 'profile', key: 'defaults/vision.active-custom-model', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/active-custom-model' },
  { scope: 'profile', key: 'defaults/vision.capture-interval-ms', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/capture-interval-ms' },
  { scope: 'profile', key: 'defaults/vision.ollama-thinking-enabled', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/ollama-thinking-enabled' },
  { scope: 'profile', key: 'defaults/vision.use-for-chat', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/use-for-chat' },
  { scope: 'profile', key: 'defaults/vision.use-for-tool-images', namespace: 'defaults', syncGroup: 'preferences', secret: false, legacyKey: 'settings/vision/use-for-tool-images' },

  // Unscoped display model defaults (model-scoped keys live under `modelSettings/<modelId>/...`)
  { scope: 'profile', key: 'modelSettings/live2d', namespace: 'modelSettings', syncGroup: 'characters', secret: false, legacyKey: 'live2d' },
  { scope: 'profile', key: 'modelSettings/three', namespace: 'modelSettings', syncGroup: 'characters', secret: false, legacyKey: 'three' },
  { scope: 'profile', key: 'modelSettings/mmd', namespace: 'modelSettings', syncGroup: 'characters', secret: false, legacyKey: 'mmd' },
  { scope: 'profile', key: 'modelSettings/spine', namespace: 'modelSettings', syncGroup: 'characters', secret: false, legacyKey: 'spine' },
  { scope: 'profile', key: 'modelSettings/selected-runtime-motion', namespace: 'modelSettings', syncGroup: 'none', secret: false, legacyKey: 'selected-runtime-motion' },
  { scope: 'profile', key: 'modelSettings/selected-runtime-motion-group', namespace: 'modelSettings', syncGroup: 'none', secret: false, legacyKey: 'selected-runtime-motion-group' },
  { scope: 'profile', key: 'modelSettings/selected-runtime-motion-index', namespace: 'modelSettings', syncGroup: 'none', secret: false, legacyKey: 'selected-runtime-motion-index' },

  // Profile-local sync switches (never uploaded)
  { scope: 'profile', key: 'sync/preferences', namespace: 'sync', syncGroup: 'none', secret: false, legacyKey: 'settings/sync' },
] as const

/**
 * Canonical catalog of device-only settings stored in `device.device_settings` (never synced to cloud).
 */
export const DEVICE_SETTINGS_CATALOG: readonly DeviceSettingDescriptor[] = [
  // Device audio hardware
  { scope: 'device', key: 'audio/input', namespace: 'audio', legacyKey: 'settings/audio/input' },
  { scope: 'device', key: 'audio/input-enabled', namespace: 'audio', legacyKey: 'settings/audio/input/enabled' },
  { scope: 'device', key: 'audio/input-off', namespace: 'audio', legacyKey: 'settings/audio/input/off' },
  { scope: 'device', key: 'audio/speech-output-muted', namespace: 'audio', legacyKey: 'settings/speech/output-muted' },
  { scope: 'device', key: 'audio/speech-output-volume', namespace: 'audio', legacyKey: 'settings/speech/output-volume' },
  { scope: 'device', key: 'audio/speech-output-volume-last-audible', namespace: 'audio', legacyKey: 'settings/speech/output-volume-last-audible' },

  // Graphics, rendering, and hardware performance
  { scope: 'device', key: 'render/live2d.auto-blink-enabled', namespace: 'render', legacyKey: 'settings/live2d/auto-blink-enabled' },
  { scope: 'device', key: 'render/live2d.force-auto-blink-enabled', namespace: 'render', legacyKey: 'settings/live2d/force-auto-blink-enabled' },
  { scope: 'device', key: 'render/live2d.max-fps', namespace: 'render', legacyKey: 'settings/live2d/max-fps' },
  { scope: 'device', key: 'render/live2d.render-scale', namespace: 'render', legacyKey: 'settings/live2d/render-scale' },
  { scope: 'device', key: 'render/three.max-fps', namespace: 'render', legacyKey: 'settings/stage-ui-three/max-fps' },
  { scope: 'device', key: 'render/three.multisampling', namespace: 'render', legacyKey: 'settings/stage-ui-three/multisampling' },
  { scope: 'device', key: 'render/three.render-scale', namespace: 'render', legacyKey: 'settings/stage-ui-three/renderScale' },
  { scope: 'device', key: 'render/three.last-committed-model-id', namespace: 'render', legacyKey: 'settings/stage-ui-three/last-committed-model-id' },
  { scope: 'device', key: 'render/three.legacy-last-model-src', namespace: 'render', legacyKey: 'settings/stage-ui-three/lastModelSrc' },
  { scope: 'device', key: 'render/mmd.render-scale', namespace: 'render', legacyKey: 'settings/mmd/render-scale' },
  { scope: 'device', key: 'render/spine.max-fps', namespace: 'render', legacyKey: 'settings/spine/max-fps' },
  { scope: 'device', key: 'render/spine.render-scale', namespace: 'render', legacyKey: 'settings/spine/render-scale' },
  { scope: 'device', key: 'render/tachie.render-scale', namespace: 'render', legacyKey: 'settings/tachie/render-scale' },
  { scope: 'device', key: 'render/beat-sync.parameters', namespace: 'render', legacyKey: 'settings/beat-sync/parameters' },
  { scope: 'device', key: 'render/beat-sync.spectrum-scale', namespace: 'render', legacyKey: 'settings/beat-sync/spectrum-scale' },
  { scope: 'device', key: 'render/disable-transitions', namespace: 'render', legacyKey: 'settings/disable-transitions' },
  { scope: 'device', key: 'render/use-page-specific-transitions', namespace: 'render', legacyKey: 'settings/use-page-specific-transitions' },
  { scope: 'device', key: 'render/streamer-mode', namespace: 'render', legacyKey: 'settings/streamer-mode' },

  // Screen ambient light (20 keys)
  { scope: 'device', key: 'ambient-light/enabled', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/enabled' },
  { scope: 'device', key: 'ambient-light/mode', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/mode' },
  { scope: 'device', key: 'ambient-light/source', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/source' },
  { scope: 'device', key: 'ambient-light/strength', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/strength' },
  { scope: 'device', key: 'ambient-light/tint', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/tint' },
  { scope: 'device', key: 'ambient-light/backlight', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/backlight' },
  { scope: 'device', key: 'ambient-light/base-curve', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/base-curve' },
  { scope: 'device', key: 'ambient-light/capture-interval-ms', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/capture-interval-ms' },
  { scope: 'device', key: 'ambient-light/color-boost', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/color-boost' },
  { scope: 'device', key: 'ambient-light/dark-base', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/dark-base' },
  { scope: 'device', key: 'ambient-light/forced-color', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/forced-color' },
  { scope: 'device', key: 'ambient-light/local-share', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/local-share' },
  { scope: 'device', key: 'ambient-light/neutral-color-weight', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/neutral-color-weight' },
  { scope: 'device', key: 'ambient-light/response-ms', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/response-ms' },
  { scope: 'device', key: 'ambient-light/sample-width', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/sample-width' },
  { scope: 'device', key: 'ambient-light/squint', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/squint' },
  { scope: 'device', key: 'ambient-light/translucent-wrap', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/translucent-wrap' },
  { scope: 'device', key: 'ambient-light/wrap-diffuse', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/wrap-diffuse' },
  { scope: 'device', key: 'ambient-light/wrap-intensity', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/wrap-intensity' },
  { scope: 'device', key: 'ambient-light/wrap-saturation', namespace: 'ambient-light', legacyKey: 'settings/screen-ambient-light/wrap-saturation' },

  // Window, layout, and desktop UI state
  { scope: 'device', key: 'layout/always-on-top', namespace: 'layout', legacyKey: 'settings/always-on-top' },
  { scope: 'device', key: 'layout/allow-visible-on-all-workspaces', namespace: 'layout', legacyKey: 'settings/allow-visible-on-all-workspaces' },
  { scope: 'device', key: 'layout/controls-island.icon-size', namespace: 'layout', legacyKey: 'settings/controls-island/icon-size' },
  { scope: 'device', key: 'layout/controls-island.fade-on-hover-enabled', namespace: 'layout', legacyKey: 'controls-island/fade-on-hover-enabled' },
  { scope: 'device', key: 'layout/controls-island.dont-show-fade-notice', namespace: 'layout', legacyKey: 'preferences/dont-show-it-again/notice/fade-on-hover' },
  { scope: 'device', key: 'layout/chat-window.danmaku-composer-folded', namespace: 'layout', legacyKey: 'chat-window/danmaku/composer-folded' },
  { scope: 'device', key: 'layout/chat-window.danmaku-hide-read', namespace: 'layout', legacyKey: 'chat-window/danmaku/hide-read-messages' },
  { scope: 'device', key: 'layout/chat-window.danmaku-characters-per-second', namespace: 'layout', legacyKey: 'chat-window/danmaku/characters-per-second' },
  { scope: 'device', key: 'layout/chat-window.danmaku-minimum-seconds', namespace: 'layout', legacyKey: 'chat-window/danmaku/minimum-seconds' },
  { scope: 'device', key: 'layout/chat-window.legacy-sessions-collapsed', namespace: 'layout', legacyKey: 'chat-window/legacy/sessions-collapsed' },
  { scope: 'device', key: 'layout/settings.needs-attention-dismissed', namespace: 'layout', legacyKey: 'settings/needs-attention/dismissed' },
  { scope: 'device', key: 'layout/fullscreen.surface-width', namespace: 'layout', legacyKey: 'fullscreen/surface-width' },
  { scope: 'device', key: 'layout/stage.chat-panel-width', namespace: 'layout', legacyKey: 'ui/stage/chat-panel-width' },
  { scope: 'device', key: 'layout/hearing.push-to-talk-shortcut', namespace: 'layout', legacyKey: 'settings/hearing/push-to-talk-shortcut' },
  { scope: 'device', key: 'layout/hearing.push-to-talk-shortcut-error', namespace: 'layout', legacyKey: 'settings/hearing/push-to-talk-shortcut-error' },
  { scope: 'device', key: 'layout/chat.approval-consents', namespace: 'layout', legacyKey: 'ui/chat/settings/approval-consents' },
  { scope: 'device', key: 'layout/io-tracer.label-width', namespace: 'layout', legacyKey: 'ui/devtools/io-tracer/label-width' },

  // Local network and desktop tool integrations
  { scope: 'device', key: 'integrations/comfyui.server-url', namespace: 'integrations', legacyKey: 'artistry-comfyui-server-url' },
  { scope: 'device', key: 'integrations/mcp.connected', namespace: 'integrations', legacyKey: 'mcp/connected' },
  { scope: 'device', key: 'integrations/mcp.server-cmd', namespace: 'integrations', legacyKey: 'settings/mcp/server-cmd' },
  { scope: 'device', key: 'integrations/mcp.server-args', namespace: 'integrations', legacyKey: 'settings/mcp/server-args' },
  { scope: 'device', key: 'integrations/home-assistant.enabled', namespace: 'integrations', legacyKey: 'settings/home-assistant/enabled' },
  { scope: 'device', key: 'integrations/home-assistant.has-credentials', namespace: 'integrations', legacyKey: 'settings/home-assistant/has-credentials' },
  { scope: 'device', key: 'integrations/home-assistant.exposure-mode', namespace: 'integrations', legacyKey: 'settings/home-assistant/exposure-mode' },
  { scope: 'device', key: 'integrations/home-assistant.allowed-entities', namespace: 'integrations', legacyKey: 'settings/home-assistant/allowed-entities' },
  { scope: 'device', key: 'integrations/home-assistant.denied-entities', namespace: 'integrations', legacyKey: 'settings/home-assistant/denied-entities' },
  { scope: 'device', key: 'integrations/connection.websocket-url', namespace: 'integrations', legacyKey: 'settings/connection/websocket-url' },
  { scope: 'device', key: 'integrations/connection.websocket-auth-token', namespace: 'integrations', legacyKey: 'settings/connection/websocket-auth-token' },
  { scope: 'device', key: 'integrations/websocket.secure-enabled', namespace: 'integrations', legacyKey: 'settings/websocket/secure-enabled' },
  { scope: 'device', key: 'integrations/server-channel.hostname', namespace: 'integrations', legacyKey: 'settings/server-channel/hostname' },
  { scope: 'device', key: 'integrations/server-channel.auth-token', namespace: 'integrations', legacyKey: 'settings/server-channel/auth-token' },
  { scope: 'device', key: 'integrations/server-channel.websocket-tls-config', namespace: 'integrations', legacyKey: 'settings/server-channel/websocket-tls-config' },

  // Biometric voiceprints (strictly device-local)
  { scope: 'device', key: 'voiceprint/records', namespace: 'voiceprint', legacyKey: 'settings/voice/voiceprints' },
  { scope: 'device', key: 'voiceprint/legacy-single', namespace: 'voiceprint', legacyKey: 'settings/voice/voiceprint' },
  { scope: 'device', key: 'voiceprint/deleted-at', namespace: 'voiceprint', legacyKey: 'settings/voice/voiceprint-deleted-at' },

  // Analytics & feature flag overrides
  { scope: 'device', key: 'telemetry/analytics-enabled', namespace: 'telemetry', legacyKey: 'settings/analytics/enabled' },
  { scope: 'device', key: 'telemetry/feature-flags', namespace: 'telemetry', legacyKey: 'settings/feature-flags' },
  { scope: 'device', key: 'telemetry/feature-flag-variants', namespace: 'telemetry', legacyKey: 'settings/feature-flag-variants' },

  // Developer & permissions
  { scope: 'device', key: 'developer/pinia-tracing', namespace: 'developer', legacyKey: 'airi:debug:pinia-tracing' },
  { scope: 'device', key: 'developer/inspect-updater-diagnostics', namespace: 'developer', legacyKey: 'settings/developer/inspect-updater-diagnostics' },
  { scope: 'device', key: 'developer/show-tool-payloads-as-json', namespace: 'developer', legacyKey: 'settings/developer/show-tool-payloads-as-json' },
  { scope: 'device', key: 'developer/notifications-title', namespace: 'developer', legacyKey: 'devtools/notifications/title' },
  { scope: 'device', key: 'developer/notifications-content', namespace: 'developer', legacyKey: 'devtools/notifications/content' },
  { scope: 'device', key: 'permissions/microphone-requested', namespace: 'permissions', legacyKey: 'permissions/microphone/requested' },
] as const

const profileDescriptorByKey = new Map<string, ProfileSettingDescriptor>(
  PROFILE_SETTINGS_CATALOG.map(entry => [entry.key, entry]),
)

const deviceDescriptorByKey = new Map<string, DeviceSettingDescriptor>(
  DEVICE_SETTINGS_CATALOG.map(entry => [entry.key, entry]),
)

const descriptorByLegacyKey = new Map<string, SettingDescriptor>([
  ...PROFILE_SETTINGS_CATALOG.filter(entry => entry.legacyKey).map(entry => [entry.legacyKey!, entry] as const),
  ...DEVICE_SETTINGS_CATALOG.filter(entry => entry.legacyKey).map(entry => [entry.legacyKey!, entry] as const),
])

const PROFILE_NAMESPACE_SET = new Set<ProfileSettingsNamespace>(['preferences', 'connections', 'defaults', 'modelSettings', 'sync'])
const DEVICE_NAMESPACE_SET = new Set<DeviceSettingsNamespace>(['meta', 'audio', 'render', 'ambient-light', 'layout', 'integrations', 'voiceprint', 'telemetry', 'developer', 'permissions'])

/** Resolves metadata for a profile setting key, supporting dynamic namespaced keys (`modelSettings/<id>/...`, `defaults/consciousness.<k>`). */
export function resolveProfileSettingDescriptor(key: string): ProfileSettingDescriptor {
  const exact = profileDescriptorByKey.get(key)
  if (exact)
    return exact

  const prefix = key.split('/')[0] as ProfileSettingsNamespace
  const namespace: ProfileSettingsNamespace = PROFILE_NAMESPACE_SET.has(prefix) ? prefix : 'preferences'
  const syncGroup: SettingsSyncGroup = namespace === 'connections'
    ? 'providers'
    : namespace === 'modelSettings'
      ? 'characters'
      : namespace === 'sync'
        ? 'none'
        : 'preferences'

  return {
    scope: 'profile',
    key,
    namespace,
    syncGroup,
    secret: false,
  }
}

/** Resolves metadata for a device setting key, supporting dynamic keys such as `integrations/factorio.server-address`. */
export function resolveDeviceSettingDescriptor(key: string): DeviceSettingDescriptor {
  const exact = deviceDescriptorByKey.get(key)
  if (exact)
    return exact

  const prefix = key.split('/')[0] as DeviceSettingsNamespace
  const namespace: DeviceSettingsNamespace = DEVICE_NAMESPACE_SET.has(prefix) ? prefix : 'layout'
  return {
    scope: 'device',
    key,
    namespace,
  }
}

/** Looks up the canonical descriptor for a legacy `localStorage` key during `v0 -> v1` migration. */
export function resolveLegacyLocalStorageDescriptor(legacyKey: string): SettingDescriptor | undefined {
  const exact = descriptorByLegacyKey.get(legacyKey)
  if (exact)
    return exact

  if (legacyKey.startsWith('settings/models/')) {
    const rest = legacyKey.slice('settings/models/'.length)
    return {
      scope: 'profile',
      key: `modelSettings/${rest}`,
      namespace: 'modelSettings',
      syncGroup: 'characters',
      secret: false,
      legacyKey,
    }
  }

  if (legacyKey.startsWith('settings/consciousness/')) {
    const field = legacyKey.slice('settings/consciousness/'.length)
    return {
      scope: 'profile',
      key: `defaults/consciousness.${field}`,
      namespace: 'defaults',
      syncGroup: 'preferences',
      secret: false,
      legacyKey,
    }
  }

  const gamingMatch = /^settings\/(factorio|minecraft)\/(.+)$/.exec(legacyKey)
  if (gamingMatch) {
    return {
      scope: 'device',
      key: `integrations/${gamingMatch[1]}.${gamingMatch[2]}`,
      namespace: 'integrations',
      legacyKey,
    }
  }

  return undefined
}

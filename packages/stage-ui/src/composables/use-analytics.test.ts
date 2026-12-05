import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useAnalytics } from './use-analytics'

const analyticsMocks = vi.hoisted(() => ({
  ensureAnalyticsInitializedMock: vi.fn(() => true),
  isStageCapacitorMock: vi.fn(() => false),
  isStageTamagotchiMock: vi.fn(() => false),
  isAnalyticsAvailableInBuildMock: vi.fn(() => true),
  recordFirstMessageMock: vi.fn(() => true),
  captureMock: vi.fn(),
}))

vi.mock('@proj-airi/stage-shared', () => ({
  getStage: () => analyticsMocks.isStageTamagotchiMock()
    ? 'tamagotchi'
    : analyticsMocks.isStageCapacitorMock()
      ? 'capacitor'
      : 'web',
  isStageCapacitor: analyticsMocks.isStageCapacitorMock,
  isStageTamagotchi: analyticsMocks.isStageTamagotchiMock,
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    locale: ref('en'),
  }),
}))

vi.mock('../libs/product-signals', () => ({
  captureAnalyticsEvent: analyticsMocks.captureMock,
  enableAnalytics: analyticsMocks.ensureAnalyticsInitializedMock,
  getAnalytics: () => ({
    emit: (event: { name: string }, payload: object, options?: object) => {
      if (options)
        return analyticsMocks.captureMock(event.name, payload, options)

      return analyticsMocks.captureMock(event.name, payload)
    },
    recordFirstMessage: analyticsMocks.recordFirstMessageMock,
  }),
  getAnalyticsPrivacyPolicyUrl: () => 'https://example.com/privacy',
  isAnalyticsAvailableInBuild: analyticsMocks.isAnalyticsAvailableInBuildMock,
}))

vi.mock('../stores/settings/analytics', () => ({
  useSettingsAnalytics: () => ({
    analyticsEnabled: true,
  }),
}))

vi.mock('../stores/settings/general', () => ({
  useSettingsGeneral: () => ({
    language: 'en',
  }),
}))

describe('useAnalytics conversation product events', () => {
  beforeEach(() => {
    analyticsMocks.captureMock.mockClear()
    analyticsMocks.recordFirstMessageMock.mockClear()
    analyticsMocks.ensureAnalyticsInitializedMock.mockClear()
    analyticsMocks.isStageCapacitorMock.mockReset()
    analyticsMocks.isStageTamagotchiMock.mockReset()
    analyticsMocks.isStageCapacitorMock.mockReturnValue(false)
    analyticsMocks.isStageTamagotchiMock.mockReturnValue(false)
    analyticsMocks.isAnalyticsAvailableInBuildMock.mockClear()
  })

  it('uses app_surface for the web runtime without occupying the event entry surface', () => {
    const analytics = useAnalytics()

    analytics.trackTtsStopClicked({
      reason: 'manual-chat',
    })

    expect(analyticsMocks.captureMock).toHaveBeenCalledWith('tts_stop_clicked', {
      app_surface: 'web',
      reason: 'manual-chat',
    })
  })

  it('captures speech mute state changes without conversation or audio content', () => {
    const analytics = useAnalytics()

    analytics.trackSpeechMuteToggled({
      muted: true,
      was_speaking: true,
    })

    expect(analyticsMocks.captureMock).toHaveBeenCalledWith('speech_mute_toggled', {
      app_surface: 'web',
      muted: true,
      was_speaking: true,
    })
  })

  it('infers the mobile surface for capacitor conversation actions', () => {
    analyticsMocks.isStageCapacitorMock.mockReturnValue(true)
    const analytics = useAnalytics()

    analytics.trackChatSessionSelected({
      source: 'sessions_drawer',
      message_count: 4,
      cloud_synced: true,
    })

    expect(analyticsMocks.captureMock).toHaveBeenCalledWith('chat_session_selected', {
      app_surface: 'mobile',
      source: 'sessions_drawer',
      message_count: 4,
      cloud_synced: true,
    })
  })

  it('infers the electron surface for destructive and recovery chat message actions', () => {
    analyticsMocks.isStageTamagotchiMock.mockReturnValue(true)
    const analytics = useAnalytics()

    analytics.trackChatMessageDeleted({
      source: 'history',
      message_role: 'assistant',
    })
    analytics.trackChatMessagesCleared({
      source: 'chat_controls',
      message_count: 3,
    })
    analytics.trackChatMessageRetried({
      source: 'history',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'chat_message_deleted', {
      app_surface: 'desktop',
      source: 'history',
      message_role: 'assistant',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'chat_messages_cleared', {
      app_surface: 'desktop',
      source: 'chat_controls',
      message_count: 3,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'chat_message_retried', {
      app_surface: 'desktop',
      source: 'history',
    })
  })

  /**
   * @example
   * analytics.trackVoiceSelected({ tts_provider_id: 'official-provider', tts_model_id: 'stepfun/tts', voice_id: 'voice-1', voice_type: 'official_selected', source: 'settings' })
   * expect(captureAnalyticsEvent).toHaveBeenCalledWith('voice_selected', expect.objectContaining({ voice_id: 'voice-1' }))
   */
  it('emits TTS voice selection events without losing provider context', () => {
    const analytics = useAnalytics()

    analytics.trackTtsProviderSelected({
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      source: 'settings',
    })
    analytics.trackVoiceSelected({
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'settings',
    })
    analytics.trackVoicePreviewPlayed({
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
    })
    analytics.trackVoicePackBound({
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_pack_id: 'pack-1',
      source: 'settings',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'tts_provider_selected', {
      app_surface: 'web',
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      source: 'settings',
      trigger_method: 'selection',
      trigger_type: 'user_action',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'voice_selected', {
      app_surface: 'web',
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'settings',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'voice_preview_played', {
      app_surface: 'web',
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'voice_pack_bound', {
      app_surface: 'web',
      tts_provider_id: 'official-provider',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_pack_id: 'pack-1',
      source: 'settings',
    })
  })

  /**
   * @example
   * analytics.trackOfficialTtsExposed({ source: 'post_first_chat', tts_provider_id: 'official-provider-speech', tts_model_id: 'stepfun/tts' })
   * expect(captureAnalyticsEvent).toHaveBeenCalledWith('official_tts_exposed', expect.objectContaining({ source: 'post_first_chat' }))
   */
  it('emits official TTS activation funnel events', () => {
    const analytics = useAnalytics()

    analytics.trackOfficialTtsExposed({
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      source: 'post_first_chat',
    })
    analytics.trackOfficialTtsPreviewStarted({
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
    })
    analytics.trackOfficialTtsPreviewSucceeded({
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
      duration_ms: 320,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'official_tts_exposed', {
      app_surface: 'web',
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      source: 'post_first_chat',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'official_tts_preview_started', {
      app_surface: 'web',
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'official_tts_preview_succeeded', {
      app_surface: 'web',
      tts_provider_id: 'official-provider-speech',
      tts_model_id: 'stepfun/tts',
      voice_id: 'longxiaochun_v2',
      voice_type: 'official_selected',
      source: 'manual_preview',
      duration_ms: 320,
    })
  })

  it('emits paywall exposure with balance bucket for monetization funnels', () => {
    const analytics = useAnalytics()

    analytics.trackPaywallSeen({
      entry_surface: 'settings_flux',
      reason: 'manual_topup',
      flux_balance_bucket: '1_100',
    })

    expect(analyticsMocks.captureMock).toHaveBeenCalledWith('paywall_seen', {
      app_surface: 'web',
      entry_surface: 'settings_flux',
      reason: 'manual_topup',
      flux_balance_bucket: '1_100',
    })
  })

  it('uses entry_surface across the pricing funnel without emitting surface', () => {
    const analytics = useAnalytics()

    analytics.trackPricingViewed('settings_flux', 'one_time')
    analytics.trackPlanSelected('price-1', {
      currency: 'USD',
      entry_surface: 'settings_flux',
    })
    analytics.trackCheckoutStarted('price-1', {
      currency: 'USD',
      entry_surface: 'settings_flux',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'pricing_page_viewed', {
      entry_surface: 'settings_flux',
      plan_period: 'one_time',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'plan_selected', {
      currency: 'USD',
      entry_surface: 'settings_flux',
      plan_id: 'price-1',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'checkout_started', {
      currency: 'USD',
      entry_surface: 'settings_flux',
      plan_id: 'price-1',
    }, { beforeNavigation: true })
  })

  /**
   * @example
   * analytics.trackMicrophonePermissionDenied({ stt_provider_id: 'browser-web-speech-api' })
   * expect(captureAnalyticsEvent).toHaveBeenCalledWith('microphone_permission_denied', expect.objectContaining({ app_surface: 'web' }))
   */
  it('emits only user-relevant voice outcome events', () => {
    const analytics = useAnalytics()

    analytics.trackMicrophonePermissionDenied({
      stt_provider_id: 'browser-web-speech-api',
      error_code: 'permission_denied',
    })
    analytics.trackVoiceInputCancelled({
      stt_provider_id: 'browser-web-speech-api',
      duration_ms: 420,
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'microphone_permission_denied', {
      app_surface: 'web',
      stt_provider_id: 'browser-web-speech-api',
      error_code: 'permission_denied',
      trigger_method: 'voice',
      trigger_type: 'user_flow_result',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'voice_input_cancelled', {
      app_surface: 'web',
      stt_provider_id: 'browser-web-speech-api',
      duration_ms: 420,
      trigger_method: 'voice',
      trigger_type: 'user_flow_result',
    })
    expect(analyticsMocks.captureMock).toHaveBeenCalledTimes(2)
  })

  /**
   * @example
   * analytics.trackProviderConnectionTestCompleted({ provider_id: 'openai-compatible', provider_mode: 'custom', success: false, error_code: 'validation_failed', duration_ms: 32 })
   * expect(captureAnalyticsEvent).toHaveBeenCalledWith('provider_connection_test_completed', expect.objectContaining({ error_code: 'validation_failed' }))
   */
  it('emits one manual provider test action and one result', () => {
    const analytics = useAnalytics()

    analytics.trackProviderConnectionTestStarted({
      provider_id: 'official-provider',
      provider_mode: 'official',
    })
    analytics.trackProviderConnectionTestCompleted({
      provider_id: 'official-provider',
      provider_mode: 'official',
      duration_ms: 18,
      success: true,
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'provider_connection_test_started', {
      app_surface: 'web',
      provider_id: 'official-provider',
      provider_mode: 'official',
      trigger_method: 'button',
      trigger_type: 'user_action',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'provider_connection_test_completed', {
      app_surface: 'web',
      provider_id: 'official-provider',
      provider_mode: 'official',
      duration_ms: 18,
      success: true,
      trigger_method: 'button',
      trigger_type: 'user_flow_result',
    })
    expect(analyticsMocks.captureMock).toHaveBeenCalledTimes(2)
  })

  it('records the provider setup result and model selections', () => {
    const analytics = useAnalytics()

    analytics.trackProviderConfigured({ provider_id: 'official-provider', provider_mode: 'official' })
    analytics.trackModelSwitched('none', 'model-b')

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'provider_configured', {
      app_surface: 'web',
      provider_id: 'official-provider',
      provider_mode: 'official',
      trigger_type: 'user_flow_result',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'model_switched', {
      app_surface: 'web',
      from_model: 'none',
      to_model: 'model-b',
      reason: 'manual',
      trigger_method: 'selection',
      trigger_type: 'user_action',
    })
  })

  it('emits P0 onboarding, quota, and feature events using canonical names', () => {
    const analytics = useAnalytics()

    analytics.trackOnboardingStarted({
      entry: 'app_start',
    })
    analytics.trackOnboardingCompleted({
      selected_provider_type: 'official',
      selected_provider_id: 'official-provider',
      selected_use_case: 'role_chat',
    })
    analytics.trackQuotaLimitReached({
      limit_type: 'flux',
      current_usage: 0,
      limit_value: 0,
      entry: 'pricing',
    })
    analytics.trackUpgradeClicked({
      source_page: 'settings_flux',
      current_plan: 'flux',
      trigger: 'manual_topup',
    })
    analytics.trackFeatureUsed({
      feature_name: 'chat',
      business_domain: 'conversation',
      entry: 'chat',
      success: true,
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'onboarding_started', {
      app_surface: 'web',
      entry: 'app_start',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'onboarding_completed', {
      app_surface: 'web',
      selected_provider_type: 'official',
      selected_provider_id: 'official-provider',
      selected_use_case: 'role_chat',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'quota_limit_reached', {
      limit_type: 'flux',
      current_usage: 0,
      limit_value: 0,
      entry: 'pricing',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'upgrade_clicked', {
      source_page: 'settings_flux',
      current_plan: 'flux',
      trigger: 'manual_topup',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'feature_used', {
      app_surface: 'web',
      feature_name: 'chat',
      business_domain: 'conversation',
      entry: 'chat',
      success: true,
    })
  })

  it('emits P1 conversation, attachment, preset, settings, and support events', () => {
    const analytics = useAnalytics()

    analytics.trackConversationCreated({
      conversation_id: 'session-1',
      source: 'new_session',
      character_id: 'character-1',
      cloud_synced: true,
    })
    analytics.trackConversationRenamed({
      conversation_id: 'session-1',
      source: 'sessions_drawer',
    })
    analytics.trackConversationShared({
      conversation_id: 'session-1',
      source: 'share_button',
    })
    analytics.trackConversationDeleted({
      conversation_id: 'session-1',
      message_count: 6,
      cloud_synced: true,
    })
    analytics.trackAttachmentUploaded({
      attachment_type: 'image',
      size_bytes: 2048,
      source: 'chat',
      success: true,
    })
    analytics.trackPresetUsed({
      preset_id: 'preset-live2d-1',
      preset_type: 'stage_model',
      source: 'settings',
    })
    analytics.trackSettingsChanged({
      setting_name: 'analytics_enabled',
      previous_value: false,
      new_value: true,
      source: 'settings',
    })
    analytics.trackSupportContacted({
      channel: 'discord',
      source: 'settings',
      category: 'payment',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'conversation_created', {
      app_surface: 'web',
      conversation_id: 'session-1',
      source: 'new_session',
      character_id: 'character-1',
      cloud_synced: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'conversation_renamed', {
      app_surface: 'web',
      conversation_id: 'session-1',
      source: 'sessions_drawer',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'conversation_shared', {
      app_surface: 'web',
      conversation_id: 'session-1',
      source: 'share_button',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'conversation_deleted', {
      app_surface: 'web',
      conversation_id: 'session-1',
      message_count: 6,
      cloud_synced: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'attachment_uploaded', {
      app_surface: 'web',
      attachment_type: 'image',
      size_bytes: 2048,
      source: 'chat',
      success: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(6, 'preset_used', {
      app_surface: 'web',
      preset_id: 'preset-live2d-1',
      preset_type: 'stage_model',
      source: 'settings',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(7, 'settings_changed', {
      app_surface: 'web',
      setting_name: 'analytics_enabled',
      previous_value: false,
      new_value: true,
      source: 'settings',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(8, 'support_contacted', {
      app_surface: 'web',
      channel: 'discord',
      source: 'settings',
      category: 'payment',
    })
  })

  /**
   * @example
   * analytics.trackBugReportSubmitted({ source: 'app', category: 'update', severity: 'major', user_type: 'unknown', entrypoint: 'about_update_error', description_length_bucket: 'medium', include_triage_context: true, screenshot_attached: true })
   * expect(captureAnalyticsEvent).toHaveBeenCalledWith('bug_report_submitted', expect.objectContaining({ category: 'update' }))
   */
  it('emits feedback and bug report events with community triage tags', () => {
    const analytics = useAnalytics()

    analytics.trackBugReportSubmitted({
      source: 'app',
      category: 'update',
      severity: 'major',
      user_type: 'unknown',
      entrypoint: 'about_update_error',
      description_length_bucket: 'medium',
      include_triage_context: true,
      screenshot_attached: true,
    })
    analytics.trackFeedbackSubmitted({
      source: 'discord',
      category: 'voice_input',
      severity: 'minor',
      user_type: 'new_user',
      entrypoint: 'community_manual_tag',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'bug_report_submitted', {
      app_surface: 'web',
      source: 'app',
      category: 'update',
      severity: 'major',
      user_type: 'unknown',
      entrypoint: 'about_update_error',
      description_length_bucket: 'medium',
      include_triage_context: true,
      screenshot_attached: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'feedback_submitted', {
      app_surface: 'web',
      source: 'discord',
      category: 'voice_input',
      severity: 'minor',
      user_type: 'new_user',
      entrypoint: 'community_manual_tag',
    })
  })

  it('emits account lifecycle events shared with the ui-server-auth surface', () => {
    const analytics = useAnalytics()

    analytics.trackPasswordChanged()
    analytics.trackPasswordResetRequested()
    analytics.trackOauthProviderLinkStarted({ provider: 'github' })
    analytics.trackOauthProviderUnlinked({ provider: 'google' })
    analytics.trackAccountDeletionRequested()
    analytics.trackOauthCallbackFailed({ stage: 'missing_flow_state' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'password_changed', { app_surface: 'web' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'password_reset_requested', { app_surface: 'web' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(
      3,
      'oauth_provider_link_started',
      { app_surface: 'web', provider: 'github' },
      { beforeNavigation: true },
    )
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'oauth_provider_unlinked', {
      app_surface: 'web',
      provider: 'google',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'account_deletion_requested', { app_surface: 'web' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(6, 'oauth_callback_failed', {
      app_surface: 'web',
      stage: 'missing_flow_state',
    })
  })

  it('emits AIRI card edit and scene background events', () => {
    const analytics = useAnalytics()

    analytics.trackCardEdited({ card_id: 'card-1' })
    analytics.trackSceneBackgroundSet({ source: 'card_gallery', cleared: false })
    analytics.trackSceneBackgroundSet({ source: 'scene_settings', cleared: true })
    analytics.trackCharacterUpdated({ character_id: 'character-1' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'card_edited', {
      app_surface: 'web',
      card_id: 'card-1',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'scene_background_set', {
      app_surface: 'web',
      source: 'card_gallery',
      cleared: false,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'scene_background_set', {
      app_surface: 'web',
      source: 'scene_settings',
      cleared: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'character_updated', {
      character_id: 'character-1',
    })
  })

  it('emits data maintenance actions as one event with an action discriminator', () => {
    const analytics = useAnalytics()

    analytics.trackDataAction({ action: 'chats_exported' })
    analytics.trackDataAction({ action: 'app_data_cleared' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'data_action', {
      app_surface: 'web',
      action: 'chats_exported',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'data_action', {
      app_surface: 'web',
      action: 'app_data_cleared',
    })
  })

  it('emits stable controls-island actions and flushes reload actions immediately', () => {
    analyticsMocks.isStageTamagotchiMock.mockReturnValue(true)
    const analytics = useAnalytics()

    analytics.trackControlsIslandAction({ action: 'toggle_chat' })
    analytics.trackControlsIslandAction({ action: 'refresh_window' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'controls_island_action', {
      action: 'toggle_chat',
      environment: 'tamagotchi',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(
      2,
      'controls_island_action',
      {
        action: 'refresh_window',
        environment: 'tamagotchi',
      },
      { beforeNavigation: true },
    )
  })

  it('emits desktop differentiator events for spotlight, widgets, updater, MCP, and pairing', () => {
    analyticsMocks.isStageTamagotchiMock.mockReturnValue(true)
    const analytics = useAnalytics()

    analytics.trackSpotlightUsed()
    analytics.trackWidgetOpened({ widget_id: 'weather' })
    analytics.trackUpdateCheckClicked({ channel: 'auto' })
    analytics.trackUpdateDownloaded({ channel: 'stable', version: '0.11.0' })
    analytics.trackUpdateInstallClicked({ channel: 'stable', version: '0.11.0' })
    analytics.trackMcpServerAdded()
    analytics.trackMcpServerRemoved()
    analytics.trackMcpConnectionTestRun({ success: false })
    analytics.trackDevicePairingQrShown()

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'spotlight_used', {})
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'widget_opened', { widget_id: 'weather' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'update_check_clicked', { channel: 'auto' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'update_downloaded', { channel: 'stable', version: '0.11.0' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(
      5,
      'update_install_clicked',
      { channel: 'stable', version: '0.11.0' },
      { beforeNavigation: true },
    )
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(6, 'mcp_server_updated', { action: 'add' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(7, 'mcp_server_updated', { action: 'remove' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(8, 'mcp_connection_test_run', { success: false })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(9, 'device_pairing_qr_shown', {})
  })

  it('emits Cloud announcement funnel events with low-cardinality fields', () => {
    const analytics = useAnalytics()

    analytics.trackAnnouncementDelivered({ announcement_id: 'rel-16', client: 'web', auto_open: true })
    analytics.trackAnnouncementOpened({ announcement_id: 'rel-16', client: 'web', surface: 'modal', trigger: 'manual' })
    analytics.trackAnnouncementViewed({ announcement_id: 'rel-16', client: 'web', surface: 'modal', layout: 'landscape' })
    analytics.trackAnnouncementActionClicked({ announcement_id: 'rel-16', client: 'web', surface: 'modal' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'announcement_delivered', {
      announcement_id: 'rel-16',
      client: 'web',
      auto_open: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'announcement_opened', {
      announcement_id: 'rel-16',
      client: 'web',
      surface: 'modal',
      trigger: 'manual',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'announcement_viewed', {
      announcement_id: 'rel-16',
      client: 'web',
      surface: 'modal',
      layout: 'landscape',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'announcement_action_clicked', {
      announcement_id: 'rel-16',
      client: 'web',
      surface: 'modal',
    })
  })
})

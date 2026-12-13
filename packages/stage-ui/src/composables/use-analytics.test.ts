import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useAnalytics } from './use-analytics'

const analyticsMocks = vi.hoisted(() => ({
  ensureAnalyticsInitializedMock: vi.fn(() => true),
  isStageCapacitorMock: vi.fn(() => false),
  isStageTamagotchiMock: vi.fn(() => false),
  isAnalyticsAvailableInBuildMock: vi.fn(() => true),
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

describe('useAnalytics product events', () => {
  beforeEach(() => {
    analyticsMocks.captureMock.mockClear()
    analyticsMocks.ensureAnalyticsInitializedMock.mockClear()
    analyticsMocks.isStageCapacitorMock.mockReset()
    analyticsMocks.isStageTamagotchiMock.mockReset()
    analyticsMocks.isStageCapacitorMock.mockReturnValue(false)
    analyticsMocks.isStageTamagotchiMock.mockReturnValue(false)
    analyticsMocks.isAnalyticsAvailableInBuildMock.mockClear()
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

  it('emits TTS voice selection and consolidated preview events', () => {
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
      is_official: true,
      duration_ms: 320,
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
      is_official: true,
      duration_ms: 320,
    })
  })

  it('folds paywall context into pricing_page_viewed without concurrent duplicate events', () => {
    const analytics = useAnalytics()

    analytics.trackPricingViewed('settings_flux', 'one_time', {
      reason: 'insufficient_balance',
      flux_balance_bucket: 'zero',
    })
    analytics.trackPlanSelected('price-1', {
      currency: 'USD',
      entry_surface: 'settings_flux',
    })
    analytics.trackCheckoutStarted('rc_go_monthly', {
      entry_surface: 'settings_flux',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'pricing_page_viewed', {
      entry_surface: 'settings_flux',
      plan_period: 'one_time',
      reason: 'insufficient_balance',
      flux_balance_bucket: 'zero',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'plan_selected', {
      currency: 'USD',
      entry_surface: 'settings_flux',
      plan_id: 'price-1',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'checkout_started', {
      entry_surface: 'settings_flux',
      plan_id: 'rc_go_monthly',
    }, { beforeNavigation: true })
  })

  it('emits microphone permission denied and provider test results as single events', () => {
    const analytics = useAnalytics()

    analytics.trackMicrophonePermissionDenied({
      stt_provider_id: 'browser-web-speech-api',
      error_code: 'permission_denied',
    })
    analytics.trackProviderConnectionTestCompleted({
      provider_id: 'official-provider',
      provider_mode: 'official',
      duration_ms: 18,
      success: true,
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'microphone_permission_denied', {
      app_surface: 'web',
      stt_provider_id: 'browser-web-speech-api',
      error_code: 'permission_denied',
      trigger_method: 'voice',
      trigger_type: 'user_flow_result',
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

  it('emits onboarding, feature, and settings events using canonical names', () => {
    const analytics = useAnalytics()

    analytics.trackOnboardingStarted({
      entry: 'app_start',
    })
    analytics.trackOnboardingStepCompleted('provider')
    analytics.trackOnboardingCompleted({
      selected_provider_type: 'official',
      selected_provider_id: 'official-provider',
      selected_use_case: 'role_chat',
    })
    analytics.trackFeatureUsed({
      feature_name: 'chat',
      business_domain: 'conversation',
      entry: 'chat',
      success: true,
    })
    analytics.trackSettingsChanged({
      setting_name: 'analytics_enabled',
      previous_value: false,
      new_value: true,
      source: 'settings',
    })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'onboarding_started', {
      app_surface: 'web',
      entry: 'app_start',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'onboarding_step_completed', {
      step: 'provider',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'onboarding_completed', {
      app_surface: 'web',
      selected_provider_type: 'official',
      selected_provider_id: 'official-provider',
      selected_use_case: 'role_chat',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'feature_used', {
      app_surface: 'web',
      feature_name: 'chat',
      business_domain: 'conversation',
      entry: 'chat',
      success: true,
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'settings_changed', {
      app_surface: 'web',
      setting_name: 'analytics_enabled',
      previous_value: false,
      new_value: true,
      source: 'settings',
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

  it('emits the events of an import from another AI app with counts and stable codes', () => {
    const analytics = useAnalytics()

    analytics.trackChatMigrationCompleted({ source: 'chatgpt', chat_count: 12, memory_count: 30, character_count: 1 })
    analytics.trackChatMigrationFailed({ stage: 'file', error_code: 'unknown_export' })
    analytics.trackChatMigrationDeleted({ source: 'paste' })
    analytics.trackChatMigrationPromptCopied()

    expect(analyticsMocks.captureMock.mock.calls).toEqual([
      ['chat_migration_completed', { app_surface: 'web', source: 'chatgpt', chat_count: 12, memory_count: 30, character_count: 1 }],
      ['chat_migration_failed', { app_surface: 'web', stage: 'file', error_code: 'unknown_export' }],
      ['chat_migration_deleted', { app_surface: 'web', source: 'paste' }],
      ['chat_migration_prompt_copied', { app_surface: 'web' }],
    ])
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
    analytics.trackUpdateDownloaded({ channel: 'stable', version: '0.11.0' })
    analytics.trackUpdateInstallClicked({ channel: 'stable', version: '0.11.0' })
    analytics.trackMcpServerRemoved()
    analytics.trackMcpConnectionTestRun({ success: false })
    analytics.trackDevicePairingQrShown()

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'spotlight_used', {})
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'widget_opened', { widget_id: 'weather' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'update_downloaded', { channel: 'stable', version: '0.11.0' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(
      4,
      'update_install_clicked',
      { channel: 'stable', version: '0.11.0' },
      { beforeNavigation: true },
    )
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'mcp_server_updated', { action: 'remove' })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(6, 'mcp_connection_test_run', { success: false })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(7, 'device_pairing_qr_shown', {})
  })

  it('emits Cloud announcement funnel events with low-cardinality fields', () => {
    const analytics = useAnalytics()

    analytics.trackAnnouncementViewed({ announcement_id: 'rel-16', client: 'web', surface: 'modal', trigger: 'manual' })
    analytics.trackAnnouncementActionClicked({ announcement_id: 'rel-16', client: 'web', surface: 'modal' })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'announcement_viewed', {
      announcement_id: 'rel-16',
      client: 'web',
      surface: 'modal',
      trigger: 'manual',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'announcement_action_clicked', {
      announcement_id: 'rel-16',
      client: 'web',
      surface: 'modal',
    })
  })

  it('emits voice call, memory approval, memory management, desktop tool approval, reply card, and unified plan/character events', () => {
    const analytics = useAnalytics()

    analytics.trackPlanSelected('rc_go_monthly', { entry_surface: 'settings_flux', payment_channel: 'revenuecat' })
    analytics.trackCharacterCreated({ character_id: 'card-1', character_type: 'card', source: 'scratch' })
    analytics.trackVoiceCallStarted({ outcome: 'started', stt_provider_id: 'sherpaw' })
    analytics.trackVoiceCallEnded({ duration_ms: 42_000, end_reason: 'user_hangup', stt_provider_id: 'sherpaw' })
    analytics.trackMemoryApprovalResolved({ approval_kind: 'memory_share', decision: 'partially_approved', unit_count: 3, kept_count: 2 })
    analytics.trackMemoryItemManaged({ item_type: 'recipe', action: 'added' })
    analytics.trackDesktopToolApprovalResolved({ lane: 'terminal', outcome: 'approved' })
    analytics.trackReplyCardInteracted({ card_type: 'reply_choices', question_count: 2, answered_count: 2 })

    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(1, 'plan_selected', {
      plan_id: 'rc_go_monthly',
      entry_surface: 'settings_flux',
      payment_channel: 'revenuecat',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(2, 'character_created', {
      character_id: 'card-1',
      character_type: 'card',
      source: 'scratch',
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(3, 'voice_call_started', {
      outcome: 'started',
      stt_provider_id: 'sherpaw',
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(4, 'voice_call_ended', {
      duration_ms: 42_000,
      end_reason: 'user_hangup',
      stt_provider_id: 'sherpaw',
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(5, 'memory_approval_resolved', {
      approval_kind: 'memory_share',
      decision: 'partially_approved',
      unit_count: 3,
      kept_count: 2,
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(6, 'memory_item_managed', {
      item_type: 'recipe',
      action: 'added',
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(7, 'desktop_tool_approval_resolved', {
      lane: 'terminal',
      outcome: 'approved',
      app_surface: 'web',
    })
    expect(analyticsMocks.captureMock).toHaveBeenNthCalledWith(8, 'reply_card_interacted', {
      card_type: 'reply_choices',
      question_count: 2,
      answered_count: 2,
      app_surface: 'web',
    })
  })
})

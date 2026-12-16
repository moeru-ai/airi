import type { ChatSource } from '@proj-airi/chat-importers'

import type { ControlsIslandAction } from '../libs/product-signals/events/controls-island'
import type { AnalyticsSurface } from '../libs/product-signals/surface'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { captureAnalyticsEvent, enableAnalytics, getAnalyticsPrivacyPolicyUrl, isAnalyticsAvailableInBuild } from '../libs/product-signals'
import { captureTrackButtonEvent } from '../libs/product-signals/events/interaction'
import { analyticsSurface } from '../libs/product-signals/surface'
import { useSettingsAnalytics } from '../stores/settings/analytics'
import { useSettingsGeneral } from '../stores/settings/general'

/**
 * User-facing chat surfaces that can emit product analytics.
 */
export type ConversationAnalyticsSurface = AnalyticsSurface

export type ProviderMode = 'official' | 'custom' | 'unknown'
export type VoiceType = 'official_default' | 'official_selected' | 'custom_configured' | 'voice_pack' | 'unknown'
export type VoiceAnalyticsSource = 'settings' | 'onboarding' | 'chat_auto_tts' | 'manual_preview'
export type FluxBalanceBucket = 'zero' | '1_100' | '101_1000' | '1001_10000' | '10000_plus' | 'unknown'
export type PricingViewReason = 'manual_topup' | 'insufficient_balance' | 'checkout_recovery' | 'unknown'
/** The app that an import came from. `paste` is an import of a pasted reply without an export file. */
export type ChatMigrationAnalyticsSource = ChatSource | 'paste'
export type ProductAnalyticsEntry = 'app_start' | 'onboarding' | 'settings' | 'chat' | 'chat_menu' | 'pricing' | 'quota_banner' | 'unknown'
export type PaymentAnalyticsChannel = 'stripe' | 'revenuecat' | 'apple_iap'
export type CharacterCreationSource = 'scratch' | 'import' | 'duplicate' | 'template' | 'migration' | 'cloud_dialog'
export type VoiceCallStartOutcome = 'started' | 'unconfigured' | 'microphone_off' | 'denied' | 'busy'
export type VoiceCallEndReason = 'user_hangup' | 'unconfigured' | 'microphone_off' | 'disposed'
export type MemoryApprovalKind = 'memory_share' | 'memory_change' | 'recipe'
export type MemoryApprovalDecision = 'approved' | 'partially_approved' | 'rejected'
export type MemoryManagedAction = 'added' | 'updated' | 'deleted' | 'made_general' | 'toggled'
export type DesktopApprovalLane = 'terminal' | 'computer_use'
export type ReplyCardInteractionType = 'reply_card' | 'reply_choices'
/** Stable, low-cardinality actions emitted by the Electron controls island. */
export type { ControlsIslandAction } from '../libs/product-signals/events/controls-island'

/**
 * Full stage vocabulary of the cross-surface `oauth_callback_failed` event.
 * The web/PKCE stages fire from `pages/auth/callback.vue`; the electron
 * relay stages fire from ui-server-auth's `electron-callback.vue`, which
 * imports this type so the two emitters can't drift apart silently.
 */
export type OauthCallbackFailureStage
  = | 'provider_error'
    | 'missing_code_or_state'
    | 'missing_flow_state'
    | 'token_exchange_failed'
    | 'parse'
    | 'relay_unreachable'

interface TtsVoiceBaseProperties {
  tts_provider_id: string
  tts_model_id: string
  source: VoiceAnalyticsSource
}

interface VoiceInputBaseProperties {
  stt_provider_id: string
  duration_ms?: number
}

interface ProviderConnectionTestProperties {
  provider_id: string
  provider_mode: ProviderMode
}

interface OnboardingProviderProperties {
  selected_provider_type: ProviderMode
  selected_provider_id?: string
  selected_use_case?: string
}

export function getConversationAnalyticsSurface(): ConversationAnalyticsSurface {
  return analyticsSurface()
}

export function useAnalytics() {
  const settingsAnalytics = useSettingsAnalytics()
  const { locale } = useI18n()

  // Resolve general settings lazily so SSR story builds that initialize stores
  // calling `useAnalytics()` do not trigger browser-only `localStorage` hooks.
  const privacyPolicyUrl = computed(() => getAnalyticsPrivacyPolicyUrl(locale.value || useSettingsGeneral().language))

  const isAnalyticsEnabled = computed(() => isAnalyticsAvailableInBuild() && settingsAnalytics.analyticsEnabled)

  function canCapture(): boolean {
    if (!isAnalyticsEnabled.value)
      return false

    return enableAnalytics()
  }

  /**
   * Records the first successful settings check of a provider: the end of the provider setup funnel.
   * A card click is not a setup step, so no event records it.
   */
  function trackProviderConfigured(properties: ProviderConnectionTestProperties) {
    if (!canCapture())
      return

    captureAnalyticsEvent('provider_configured', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
      trigger_type: 'user_flow_result',
    })
  }

  /**
   * Pricing funnel — step 1.
   * Folds paywall context (`reason`, `flux_balance_bucket`) into properties so
   * entering a billing surface emits one event instead of concurrent duplicates.
   */
  function trackPricingViewed(
    entrySurface: string,
    planPeriod?: 'monthly' | 'annual' | 'one_time',
    context?: {
      reason?: PricingViewReason
      flux_balance_bucket?: FluxBalanceBucket
    },
  ) {
    if (!canCapture())
      return
    captureAnalyticsEvent('pricing_page_viewed', {
      entry_surface: entrySurface,
      ...(planPeriod && { plan_period: planPeriod }),
      ...(context?.reason && { reason: context.reason }),
      ...(context?.flux_balance_bucket && { flux_balance_bucket: context.flux_balance_bucket }),
    })
  }

  /**
   * Pricing funnel — step 2. Fires when the user selects a plan before
   * server-side `checkout_created` and `payment_completed` complete the funnel.
   */
  function trackPlanSelected(planId: string, properties: {
    entry_surface: string
    price_minor_unit?: number
    currency?: string
    payment_channel?: PaymentAnalyticsChannel
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('plan_selected', { plan_id: planId, ...properties })
  }

  /**
   * Client-initiated checkout start for flows without a server checkout route
   * (for example RevenueCat web checkout). Server webhooks emit `payment_completed`.
   */
  function trackCheckoutStarted(planId: string, properties: { entry_surface: string, checkout_session_id?: string, price_minor_unit?: number, currency?: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent(
      'checkout_started',
      { plan_id: planId, ...properties },
      { beforeNavigation: true },
    )
  }

  /**
   * OAuth/OIDC callback landing failed before a session existed. Stage
   * values map 1:1 to the guard branches in `pages/auth/callback.vue` so
   * the funnel can tell a provider-side denial from a lost PKCE state.
   */
  function trackOauthCallbackFailed(properties: {
    stage: Extract<OauthCallbackFailureStage, 'provider_error' | 'missing_code_or_state' | 'missing_flow_state' | 'token_exchange_failed'>
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('oauth_callback_failed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Account lifecycle (shared with apps/ui-server-auth) ─────────────

  function trackPasswordChanged() {
    if (!canCapture())
      return
    captureAnalyticsEvent('password_changed', { app_surface: getConversationAnalyticsSurface() })
  }

  function trackPasswordResetRequested() {
    if (!canCapture())
      return
    captureAnalyticsEvent('password_reset_requested', { app_surface: getConversationAnalyticsSurface() })
  }

  function trackOauthProviderLinkStarted(properties: { provider: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent(
      'oauth_provider_link_started',
      {
        ...properties,
        app_surface: getConversationAnalyticsSurface(),
      },
      { beforeNavigation: true },
    )
  }

  function trackOauthProviderUnlinked(properties: { provider: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('oauth_provider_unlinked', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** Records explicit deletion intent before the server accepts or rejects the request. */
  function trackAccountDeletionRequested() {
    if (!canCapture())
      return
    captureAnalyticsEvent('account_deletion_requested', { app_surface: getConversationAnalyticsSurface() })
  }

  /** Records server-confirmed deletion while honoring the same analytics consent as other events. */
  function trackAccountDeletionCompleted() {
    if (!canCapture())
      return
    captureAnalyticsEvent('account_deletion_completed', { app_surface: getConversationAnalyticsSurface() })
  }

  function trackOnboardingStarted(properties: { entry: ProductAnalyticsEntry }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('onboarding_started', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackOnboardingStepCompleted(step: string) {
    if (!canCapture())
      return
    captureAnalyticsEvent('onboarding_step_completed', { step })
  }

  function trackOnboardingCompleted(properties: OnboardingProviderProperties) {
    if (!canCapture())
      return
    captureAnalyticsEvent('onboarding_completed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** Retention driver — character creation is a strong D7 retention predictor. */
  function trackCharacterCreated(properties: {
    character_id?: string
    character_type?: 'built_in' | 'custom' | 'card'
    source?: CharacterCreationSource
    voice_enabled?: boolean
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('character_created', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackModelSwitched(fromModel: string, toModel: string, reason: 'manual' | 'auto' = 'manual') {
    if (!canCapture())
      return
    captureAnalyticsEvent('model_switched', {
      from_model: fromModel,
      to_model: toModel,
      reason,
      app_surface: getConversationAnalyticsSurface(),
      trigger_method: reason === 'manual' ? 'selection' : 'automatic',
      trigger_type: reason === 'manual' ? 'user_action' : 'user_flow_result',
    })
  }

  function trackProviderConnectionTestCompleted(properties: ProviderConnectionTestProperties & {
    duration_ms: number
    success: boolean
    error_code?: string
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('provider_connection_test_completed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
      trigger_method: 'button',
      trigger_type: 'user_flow_result',
    })
  }

  // ─── Conversation & speech events ────────────────────────────────────

  function trackChatSessionSelected(properties: { source: 'sessions_drawer', message_count: number, cloud_synced: boolean }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('chat_session_selected', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackSttFailed(properties: { provider: string, error_code?: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('stt_failed', properties)
  }

  function trackMicrophonePermissionDenied(properties: VoiceInputBaseProperties & { error_code?: 'permission_denied' | string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('microphone_permission_denied', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
      trigger_method: 'voice',
      trigger_type: 'user_flow_result',
    })
  }

  function trackTtsProviderSelected(properties: TtsVoiceBaseProperties) {
    if (!canCapture())
      return
    captureAnalyticsEvent('tts_provider_selected', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
      trigger_method: properties.source === 'chat_auto_tts' ? 'automatic' : 'selection',
      trigger_type: properties.source === 'chat_auto_tts' ? 'user_flow_result' : 'user_action',
    })
  }

  function trackVoiceSelected(properties: TtsVoiceBaseProperties & {
    voice_id: string
    voice_type: VoiceType
    voice_pack_id?: string
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('voice_selected', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackVoicePreviewPlayed(properties: TtsVoiceBaseProperties & {
    voice_id: string
    voice_type: VoiceType
    voice_pack_id?: string
    is_official?: boolean
    duration_ms?: number
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('voice_preview_played', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackSettingsChanged(properties: {
    setting_name: string
    previous_value?: string | number | boolean
    new_value: string | number | boolean
    source: ProductAnalyticsEntry
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('settings_changed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── AIRI card & character events ────────────────────────────────────

  function trackCardEdited(properties: { card_id: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('card_edited', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** Stage background switched on the active card. `cleared` = set to none. */
  function trackSceneBackgroundSet(properties: { source: 'scene_settings' | 'card_gallery', cleared: boolean }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('scene_background_set', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackCharacterUpdated(properties: { character_id: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('character_updated', properties)
  }

  function trackCharacterDeleted(properties: { character_id: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('character_deleted', properties)
  }

  function trackFeatureUsed(properties: {
    feature_name: string
    business_domain: string
    entry: ProductAnalyticsEntry
    success: boolean
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('feature_used', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Data maintenance (churn-precursor signals) ──────────────────────

  function trackDataAction(properties: {
    action: 'chats_exported' | 'chats_imported' | 'chats_cleared' | 'app_data_cleared' | 'models_cache_cleared' | 'modules_settings_reset' | 'provider_settings_reset' | 'desktop_state_reset'
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('data_action', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Import from another AI app ──────────────────────────────────────

  /** One finished import. The counts say what the import added. */
  function trackChatMigrationCompleted(properties: {
    source: ChatMigrationAnalyticsSource
    chat_count: number
    memory_count: number
    character_count: number
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('chat_migration_completed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** An import that stopped. `stage` says whether the export file or the write failed. */
  function trackChatMigrationFailed(properties: {
    stage: 'file' | 'import'
    error_code: 'unknown_export' | 'file_too_large' | 'file_read_failed' | 'import_failed'
    source?: ChatMigrationAnalyticsSource
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('chat_migration_failed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** The owner deleted the chats, the characters, and the memory of one earlier import. */
  function trackChatMigrationDeleted(properties: { source: ChatMigrationAnalyticsSource }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('chat_migration_deleted', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  /** The owner copied the prompt that asks another AI app for its memory. */
  function trackChatMigrationPromptCopied() {
    if (!canCapture())
      return
    captureAnalyticsEvent('chat_migration_prompt_copied', {
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Desktop (Electron / Tamagotchi) differentiators ─────────────────

  function trackControlsIslandAction(properties: { action: ControlsIslandAction }) {
    captureTrackButtonEvent({ name: 'controls_island_action', ...properties })
  }

  function trackSpotlightUsed() {
    if (!canCapture())
      return
    captureAnalyticsEvent('spotlight_used', {})
  }

  function trackWidgetOpened(properties: { widget_id: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('widget_opened', properties)
  }

  function trackUpdateDownloaded(properties: { channel: string, version?: string }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('update_downloaded', properties)
  }

  /** User confirmed restart-and-install; the app quits right after. */
  function trackUpdateInstallClicked(properties: { channel: string, version?: string }) {
    captureTrackButtonEvent({ name: 'update_install_clicked', ...properties })
  }

  function trackMcpServerRemoved() {
    captureTrackButtonEvent({ name: 'mcp_server_updated', action: 'remove' })
  }

  function trackMcpConnectionTestRun(properties: { success: boolean }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('mcp_connection_test_run', properties)
  }

  function trackDevicePairingQrShown() {
    if (!canCapture())
      return
    captureAnalyticsEvent('device_pairing_qr_shown', {})
  }

  // ─── Cloud announcements funnel ──────────────────────────────────────

  function trackAnnouncementViewed(properties: {
    announcement_id: string
    client: 'web' | 'desktop' | 'mobile'
    surface: 'modal' | 'drawer'
    trigger: 'auto' | 'manual' | 'switch'
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('announcement_viewed', properties)
  }

  function trackAnnouncementActionClicked(properties: {
    announcement_id: string
    client: 'web' | 'desktop' | 'mobile'
    surface: 'modal' | 'drawer'
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('announcement_action_clicked', properties)
  }

  // ─── Voice call lifecycle ────────────────────────────────────────────

  function trackVoiceCallStarted(properties: {
    outcome: VoiceCallStartOutcome
    stt_provider_id: string
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('voice_call_started', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackVoiceCallEnded(properties: {
    duration_ms: number
    end_reason: VoiceCallEndReason
    stt_provider_id: string
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('voice_call_ended', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Long-term memory & recipes ──────────────────────────────────────

  function trackMemoryApprovalResolved(properties: {
    approval_kind: MemoryApprovalKind
    decision: MemoryApprovalDecision
    unit_count: number
    kept_count: number
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('memory_approval_resolved', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  function trackMemoryItemManaged(properties: {
    item_type: 'memory' | 'recipe'
    action: MemoryManagedAction
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('memory_item_managed', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Desktop tool approval ───────────────────────────────────────────

  function trackDesktopToolApprovalResolved(properties: {
    lane: DesktopApprovalLane
    outcome: 'approved' | 'rejected'
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('desktop_tool_approval_resolved', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  // ─── Rich reply cards & choice questions ─────────────────────────────

  function trackReplyCardInteracted(properties: {
    card_type: ReplyCardInteractionType
    question_count?: number
    answered_count?: number
  }) {
    if (!canCapture())
      return
    captureAnalyticsEvent('reply_card_interacted', {
      ...properties,
      app_surface: getConversationAnalyticsSurface(),
    })
  }

  return {
    privacyPolicyUrl,
    trackProviderConfigured,
    trackPricingViewed,
    trackPlanSelected,
    trackCheckoutStarted,
    trackOauthCallbackFailed,
    trackPasswordChanged,
    trackPasswordResetRequested,
    trackOauthProviderLinkStarted,
    trackOauthProviderUnlinked,
    trackAccountDeletionRequested,
    trackAccountDeletionCompleted,
    trackOnboardingStarted,
    trackOnboardingStepCompleted,
    trackOnboardingCompleted,
    trackCharacterCreated,
    trackCharacterUpdated,
    trackCharacterDeleted,
    trackModelSwitched,
    trackProviderConnectionTestCompleted,
    trackChatSessionSelected,
    trackSttFailed,
    trackMicrophonePermissionDenied,
    trackTtsProviderSelected,
    trackVoiceSelected,
    trackVoicePreviewPlayed,
    trackSettingsChanged,
    trackCardEdited,
    trackSceneBackgroundSet,
    trackFeatureUsed,
    trackDataAction,
    trackChatMigrationCompleted,
    trackChatMigrationFailed,
    trackChatMigrationDeleted,
    trackChatMigrationPromptCopied,
    trackControlsIslandAction,
    trackSpotlightUsed,
    trackWidgetOpened,
    trackUpdateDownloaded,
    trackUpdateInstallClicked,
    trackMcpServerRemoved,
    trackMcpConnectionTestRun,
    trackDevicePairingQrShown,
    trackAnnouncementViewed,
    trackAnnouncementActionClicked,
    trackVoiceCallStarted,
    trackVoiceCallEnded,
    trackMemoryApprovalResolved,
    trackMemoryItemManaged,
    trackDesktopToolApprovalResolved,
    trackReplyCardInteracted,
  }
}

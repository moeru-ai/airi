import type { FeatureFlag } from './feature-flags'

import { parse } from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildFeatureFlagsPath, CHAT_MIGRATION_FLAG, CLOUD_ANNOUNCEMENTS_FLAG, collectActiveFeatureFlagKeys, COMPOSIO_FLAG, CONVERSATION_COMPACT_FLAG, featureFlagResponseSchema, featureFlags, FULLSCREEN_WORKSPACE_FLAG, MEMORY_SYNC_FLAG, normalizeFeatureFlagClientVersion, offeredFeatureFlags, registerFeatureFlagClientVersionProvider, resolveFeatureFlag, resolveFeatureFlagClientVersion, resolveFeatureVariant } from './feature-flags'

const feature: FeatureFlag = { key: 'test-feature', titleKey: 'test.title', descriptionKey: 'test.description', defaultEnabled: false, availability: 'local' }

describe('feature flag decisions', () => {
  it('keeps Compact Off by default and offers one scheduling variant at a time', () => {
    expect(featureFlags).toContain(CONVERSATION_COMPACT_FLAG)
    expect(resolveFeatureFlag(CONVERSATION_COMPACT_FLAG, undefined, undefined, false).enabled).toBe(false)
    expect(resolveFeatureVariant(CONVERSATION_COMPACT_FLAG, undefined)).toBe('synchronous')
    expect(resolveFeatureVariant(CONVERSATION_COMPACT_FLAG, 'background')).toBe('background')
    expect(CONVERSATION_COMPACT_FLAG.variants?.options.map(option => option.value)).toEqual(['synchronous', 'background'])
  })
  it('allows local choices without a cloud grant or an account', () => {
    expect(resolveFeatureFlag(feature, undefined, undefined, false)).toEqual({ enabled: false, source: 'default', selectable: true })
    expect(resolveFeatureFlag(feature, true, undefined, false)).toEqual({ enabled: true, source: 'local', selectable: true })
  })

  it('ignores cloud policies for local-only flags', () => {
    expect(resolveFeatureFlag(feature, false, { key: feature.key, mode: 'cloud-controlled', source: 'global' }, true).enabled).toBe(false)
  })

  it('hides and disables missing cloud grants despite saved preferences and local defaults', () => {
    expect(resolveFeatureFlag({ ...feature, availability: 'cloud', defaultEnabled: true }, true, undefined, true))
      .toEqual({ enabled: false, source: 'default', selectable: false })
  })

  it('requires an account for opt-in grants and starts disabled', () => {
    const optIn: FeatureFlag = { ...feature, availability: 'cloud' }
    const policy = { key: feature.key, mode: 'cloud-opt-in', source: 'account' } as const
    expect(resolveFeatureFlag(optIn, true, policy, false)).toEqual({ enabled: false, source: 'default', selectable: false })
    expect(resolveFeatureFlag(optIn, undefined, policy, true)).toEqual({ enabled: false, source: 'account', selectable: true })
    expect(resolveFeatureFlag(optIn, true, policy, true)).toEqual({ enabled: true, source: 'local', selectable: true })
    expect(resolveFeatureFlag(optIn, false, policy, true).enabled).toBe(false)
  })

  it('applies cloud control without exposing a toggle or accepting device preferences', () => {
    const controlled: FeatureFlag = { ...feature, availability: 'cloud' }
    const policy = { key: feature.key, mode: 'cloud-controlled', source: 'global' } as const
    expect(resolveFeatureFlag(controlled, false, policy, false)).toEqual({ enabled: true, source: 'global', selectable: false })
    expect(resolveFeatureFlag(controlled, true, undefined, true).enabled).toBe(false)
  })

  it('lets Cloud change modes without changing client registration', () => {
    const cloud: FeatureFlag = { ...feature, availability: 'cloud' }
    const optIn = { key: feature.key, mode: 'cloud-opt-in', source: 'account' } as const
    const controlled = { key: feature.key, mode: 'cloud-controlled', source: 'global' } as const
    expect(resolveFeatureFlag(cloud, false, optIn, true)).toEqual({ enabled: false, source: 'local', selectable: true })
    expect(resolveFeatureFlag(cloud, false, controlled, true)).toEqual({ enabled: true, source: 'global', selectable: false })
    expect(resolveFeatureFlag(cloud, false, optIn, true)).toEqual({ enabled: false, source: 'local', selectable: true })
  })

  it('rejects grants for a different flag', () => {
    expect(resolveFeatureFlag({ ...feature, availability: 'cloud' }, true, { key: 'other', mode: 'cloud-controlled', source: 'global' }, true).enabled).toBe(false)
  })

  it('validates cloud modes at the response boundary', () => {
    expect(() => parse(featureFlagResponseSchema, { flags: [{ key: feature.key, mode: 'local', source: 'account' }] })).toThrow()
  })

  // The standalone settings window stays the default, so a user opts in to the fullscreen mode.
  it('registers the main window fullscreen mode as a local, off-by-default choice', () => {
    expect(featureFlags).toContain(FULLSCREEN_WORKSPACE_FLAG)
    expect(resolveFeatureFlag(FULLSCREEN_WORKSPACE_FLAG, undefined, undefined, false)).toEqual({ enabled: false, source: 'default', selectable: true })
  })

  // The web and mobile apps have no main window, so their experiments page leaves the mode out.
  it('offers desktop-only experiments only in the desktop app', () => {
    expect(offeredFeatureFlags(true)).toContain(FULLSCREEN_WORKSPACE_FLAG)
    expect(offeredFeatureFlags(false)).not.toContain(FULLSCREEN_WORKSPACE_FLAG)
  })

  // A device can keep a choice that a later version no longer offers. The feature then runs its first variant.
  it('resolves the saved variant, and falls back to the first one for a missing or unknown choice', () => {
    expect(resolveFeatureVariant(FULLSCREEN_WORKSPACE_FLAG, 'multi-window')).toBe('multi-window')
    expect(resolveFeatureVariant(FULLSCREEN_WORKSPACE_FLAG, undefined)).toBe('single-window')
    expect(resolveFeatureVariant(FULLSCREEN_WORKSPACE_FLAG, 'removed-mode')).toBe('single-window')
    expect(resolveFeatureVariant(feature, 'multi-window')).toBeUndefined()
  })

  it('gates Cloud announcements off by default until Cloud grants rollout access', () => {
    expect(featureFlags).toContain(CLOUD_ANNOUNCEMENTS_FLAG)
    expect(offeredFeatureFlags(true)).toContain(CLOUD_ANNOUNCEMENTS_FLAG)
    expect(offeredFeatureFlags(false)).toContain(CLOUD_ANNOUNCEMENTS_FLAG)
    expect(resolveFeatureFlag(CLOUD_ANNOUNCEMENTS_FLAG, undefined, undefined, false)).toEqual({ enabled: false, source: 'default', selectable: false })
    expect(resolveFeatureFlag(CLOUD_ANNOUNCEMENTS_FLAG, undefined, { key: CLOUD_ANNOUNCEMENTS_FLAG.key, mode: 'cloud-controlled', source: 'account' }, true)).toEqual({ enabled: true, source: 'account', selectable: false })
    expect(resolveFeatureFlag(CLOUD_ANNOUNCEMENTS_FLAG, undefined, { key: CLOUD_ANNOUNCEMENTS_FLAG.key, mode: 'cloud-controlled', source: 'global' }, false)).toEqual({ enabled: true, source: 'global', selectable: false })
  })

  it('gates the import from another AI app off by default until Cloud grants rollout access', () => {
    expect(offeredFeatureFlags(false)).toContain(CHAT_MIGRATION_FLAG)
    expect(resolveFeatureFlag(CHAT_MIGRATION_FLAG, undefined, undefined, true)).toEqual({ enabled: false, source: 'default', selectable: false })
    expect(resolveFeatureFlag(CHAT_MIGRATION_FLAG, undefined, { key: CHAT_MIGRATION_FLAG.key, mode: 'cloud-controlled', source: 'global' }, false)).toEqual({ enabled: true, source: 'global', selectable: false })
  })

  it('gates Composio off by default until Cloud grants rollout access', () => {
    expect(featureFlags).toContain(COMPOSIO_FLAG)
    expect(offeredFeatureFlags(false)).toContain(COMPOSIO_FLAG)
    expect(resolveFeatureFlag(COMPOSIO_FLAG, undefined, undefined, true)).toEqual({ enabled: false, source: 'default', selectable: false })
    expect(resolveFeatureFlag(COMPOSIO_FLAG, undefined, { key: COMPOSIO_FLAG.key, mode: 'cloud-controlled', source: 'account' }, true)).toEqual({ enabled: true, source: 'account', selectable: false })
  })

  it('collects sorted active feature flag keys including server-scoped cloud-controlled policies while excluding non-offered desktop flags', () => {
    const webOffered = offeredFeatureFlags(false)
    const policies = [
      { key: MEMORY_SYNC_FLAG.key, mode: 'cloud-controlled' as const, source: 'global' as const },
      { key: 'daily-checkin', mode: 'cloud-controlled' as const, source: 'account' as const },
      { key: FULLSCREEN_WORKSPACE_FLAG.key, mode: 'cloud-controlled' as const, source: 'global' as const },
      { key: 'unknown-opt-in', mode: 'cloud-opt-in' as const, source: 'account' as const },
    ]
    const keys = collectActiveFeatureFlagKeys(
      webOffered,
      policies,
      item => item.key === CONVERSATION_COMPACT_FLAG.key || resolveFeatureFlag(item, undefined, policies.find(p => p.key === item.key), true).enabled,
    )
    expect(keys).toEqual(['conversation-compact', 'daily-checkin', 'memory-sync'])
  })
})

describe('feature flag client version helpers', () => {
  afterEach(() => {
    registerFeatureFlagClientVersionProvider(null)
  })

  it('normalizes valid SemVer 2.0.0 strings and drops dev placeholders or invalid values', () => {
    expect(normalizeFeatureFlagClientVersion('0.16.0')).toBe('0.16.0')
    expect(normalizeFeatureFlagClientVersion(' v0.16.1-beta.2+20261215 ')).toBe('0.16.1-beta.2+20261215')
    expect(normalizeFeatureFlagClientVersion('V1.0.0-rc.1')).toBe('1.0.0-rc.1')
    expect(normalizeFeatureFlagClientVersion('0.0.0')).toBe('')
    expect(normalizeFeatureFlagClientVersion('v0.0.0')).toBe('')
    expect(normalizeFeatureFlagClientVersion('0.0.0 (abc1234)')).toBe('')
    expect(normalizeFeatureFlagClientVersion('dev')).toBe('')
    expect(normalizeFeatureFlagClientVersion('')).toBe('')
    expect(normalizeFeatureFlagClientVersion(null)).toBe('')
  })

  it('builds /v1/feature-flags paths with client and optional clientVersion', () => {
    expect(buildFeatureFlagsPath('web', '0.16.0')).toBe('/v1/feature-flags?client=web')
    expect(buildFeatureFlagsPath('desktop', 'v0.16.0')).toBe('/v1/feature-flags?client=desktop&clientVersion=0.16.0')
    expect(buildFeatureFlagsPath('mobile', '0.16.0-beta.1')).toBe('/v1/feature-flags?client=mobile&clientVersion=0.16.0-beta.1')
    expect(buildFeatureFlagsPath('desktop', '0.0.0')).toBe('/v1/feature-flags?client=desktop')
    expect(buildFeatureFlagsPath('mobile', 'dev')).toBe('/v1/feature-flags?client=mobile')
  })

  it('resolves and caches the registered provider and falls back cleanly on failure', async () => {
    expect(await resolveFeatureFlagClientVersion('0.16.0')).toBe('0.16.0')
    expect(await resolveFeatureFlagClientVersion('0.0.0')).toBe('')

    const provider = vi.fn(async () => 'v0.16.2')
    registerFeatureFlagClientVersionProvider(provider)
    expect(await resolveFeatureFlagClientVersion('0.16.0')).toBe('0.16.2')
    expect(await resolveFeatureFlagClientVersion('0.16.0')).toBe('0.16.2')
    expect(provider).toHaveBeenCalledTimes(1)

    registerFeatureFlagClientVersionProvider(async () => {
      throw new Error('ipc unavailable')
    })
    expect(await resolveFeatureFlagClientVersion('0.16.0')).toBe('0.16.0')

    registerFeatureFlagClientVersionProvider(async () => '0.0.0')
    expect(await resolveFeatureFlagClientVersion('0.16.1')).toBe('0.16.1')
  })
})

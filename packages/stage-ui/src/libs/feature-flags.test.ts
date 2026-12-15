import type { FeatureFlag } from './feature-flags'

import { parse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { CHAT_MIGRATION_FLAG, CLOUD_ANNOUNCEMENTS_FLAG, COMPOSIO_FLAG, CONVERSATION_COMPACT_FLAG, featureFlagResponseSchema, featureFlags, FULLSCREEN_WORKSPACE_FLAG, offeredFeatureFlags, resolveFeatureFlag, resolveFeatureVariant } from './feature-flags'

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
})

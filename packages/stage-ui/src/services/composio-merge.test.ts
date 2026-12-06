import { describe, expect, it } from 'vitest'

import {
  inferToolkitFromToolSlug,
  mergeComposioSettingsSync,
  mergeComposioToolkits,
  normalizeToolkitSlug,
} from './composio-merge'

describe('composio-merge', () => {
  it('normalizes toolkit slugs and infers prefixes from tool slugs', () => {
    expect(normalizeToolkitSlug('  GitHub  ')).toBe('github')
    expect(inferToolkitFromToolSlug('GMAIL_FETCH_EMAILS')).toBe('gmail')
    expect(inferToolkitFromToolSlug('NOUNDERSCORE')).toBeNull()
  })

  it('deduplicates cloud and local toolkits using override > preferredSource > fallback precedence', () => {
    const result = mergeComposioToolkits(
      [
        {
          slug: 'gmail',
          name: 'Gmail',
          logo: 'https://example.com/gmail.png',
          isNoAuth: false,
          isConnected: true,
          connectedAccountId: 'ca_cloud_gmail',
          connectionStatus: 'ACTIVE',
        },
        {
          slug: 'github',
          name: 'GitHub',
          logo: 'https://example.com/github.png',
          isNoAuth: false,
          isConnected: true,
          connectedAccountId: 'ca_cloud_github',
          connectionStatus: 'ACTIVE',
        },
      ],
      [
        {
          slug: 'GMAIL',
          name: 'Gmail',
          logo: null,
          isNoAuth: false,
          isConnected: true,
          connectedAccountId: 'ca_local_gmail',
          connectionStatus: 'ACTIVE',
        },
        {
          slug: 'notion',
          name: 'Notion',
          logo: 'https://example.com/notion.png',
          isNoAuth: false,
          isConnected: true,
          connectedAccountId: 'ca_local_notion',
          connectionStatus: 'ACTIVE',
        },
      ],
      {
        preferredSource: 'cloud',
        toolkitSourceOverrides: { gmail: 'local' },
        disabledToolkits: ['github'],
        cloudAvailable: true,
      },
    )

    const bySlug = new Map(result.toolkits.map(item => [item.slug, item]))

    // Override wins over preferredSource ('cloud').
    expect(bySlug.get('gmail')?.activeSource).toBe('local')
    expect(bySlug.get('gmail')?.hasBothConnections).toBe(true)
    expect(bySlug.get('gmail')?.enabledForAgent).toBe(true)

    // Disabled toolkit keeps activeSource metadata but is excluded from agent execution.
    expect(bySlug.get('github')?.activeSource).toBe('cloud')
    expect(bySlug.get('github')?.disabled).toBe(true)
    expect(bySlug.get('github')?.enabledForAgent).toBe(false)

    // Local-only toolkit remains active via fallback and appears as a migration candidate.
    expect(bySlug.get('notion')?.activeSource).toBe('local')
    expect(bySlug.get('notion')?.enabledForAgent).toBe(true)
    expect(result.migrationCandidates).toEqual([{
      slug: 'notion',
      name: 'Notion',
      logo: 'https://example.com/notion.png',
      localConnectedAccountId: 'ca_local_notion',
    }])
  })

  it('suppresses migration candidates when cloud is unavailable', () => {
    const result = mergeComposioToolkits(
      [],
      [{
        slug: 'slack',
        name: 'Slack',
        logo: null,
        isNoAuth: false,
        isConnected: true,
        connectedAccountId: 'ca_local_slack',
        connectionStatus: 'ACTIVE',
      }],
      {
        preferredSource: 'cloud',
        toolkitSourceOverrides: {},
        disabledToolkits: [],
        cloudAvailable: false,
      },
    )

    expect(result.toolkits[0]?.activeSource).toBe('local')
    expect(result.migrationCandidates).toEqual([])
  })

  it('merges synced settings while keeping a working local BYOK key intact', () => {
    const merged = mergeComposioSettingsSync(
      {
        updatedAt: '2026-12-06T08:00:00.000Z',
        settings: {
          enabled: true,
          preferredSource: 'local',
          toolkitSourceOverrides: { gmail: 'local' },
          disabledToolkits: ['slack'],
          localApiKey: 'ak_device_key',
          localBaseUrl: 'https://backend.composio.dev',
          localUserId: 'airi-local-1',
        },
      },
      {
        updatedAt: '2026-12-06T09:00:00.000Z',
        settings: {
          enabled: false,
          preferredSource: 'cloud',
          toolkitSourceOverrides: { notion: 'cloud' },
          disabledToolkits: ['linear'],
          localApiKey: '',
        },
      },
    )

    expect(merged.enabled).toBe(true)
    expect(merged.preferredSource).toBe('cloud')
    expect(merged.localApiKey).toBe('ak_device_key')
    expect(merged.toolkitSourceOverrides).toEqual({ gmail: 'local', notion: 'cloud' })
    expect(merged.disabledToolkits).toEqual(['linear', 'slack'])
  })
})

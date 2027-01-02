import type { PortablePreferenceRule, UserPreferenceProfile } from '@proj-airi/computer-use-mcp'

import process from 'node:process'

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { redactText } from '@proj-airi/computer-use-mcp'

export const USER_PREFERENCES_FILENAME = 'user-preferences.json'

const VALID_SCOPES = new Set<PortablePreferenceRule['scope']>(['global', 'project', 'session'])
const VALID_CATEGORIES = new Set<PortablePreferenceRule['category']>(['style', 'workflow', 'format', 'safety', 'other'])
const VALID_SOURCES = new Set<PortablePreferenceRule['source']>(['explicit_user', 'correction', 'inferred'])

export const CANONICAL_PREFERENCE_RULE_IDS = {
  directness: 'pref:directness',
  avoidDefensiveLanguage: 'pref:avoid_defensive_language',
  proactiveExecution: 'pref:proactive_execution',
} as const

function cloneProfile(profile: UserPreferenceProfile): UserPreferenceProfile {
  return {
    version: profile.version,
    revision: profile.revision,
    rules: profile.rules.map(rule => ({ ...rule })),
    updatedAt: profile.updatedAt,
  }
}

export function getDefaultUserPreferenceProfile(): UserPreferenceProfile {
  const now = new Date().toISOString()
  return {
    version: 1,
    revision: 0,
    rules: [],
    updatedAt: now,
  }
}

function normalizeRule(raw: unknown, fallbackTime: string): PortablePreferenceRule | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' && record.id.trim() ? redactText(record.id.trim()).value : ''
  const rule = typeof record.rule === 'string' && record.rule.trim() ? redactText(record.rule.trim()).value : ''
  if (!id || !rule)
    return undefined

  const scope = VALID_SCOPES.has(record.scope as PortablePreferenceRule['scope'])
    ? (record.scope as PortablePreferenceRule['scope'])
    : 'global'
  const category = VALID_CATEGORIES.has(record.category as PortablePreferenceRule['category'])
    ? (record.category as PortablePreferenceRule['category'])
    : 'style'
  const source = VALID_SOURCES.has(record.source as PortablePreferenceRule['source'])
    ? (record.source as PortablePreferenceRule['source'])
    : 'explicit_user'
  const confidence = typeof record.confidence === 'number' && Number.isFinite(record.confidence)
    ? Math.max(0, Math.min(1, record.confidence))
    : 1

  return {
    id,
    scope,
    category,
    rule,
    confidence,
    source,
    enabled: record.enabled !== false,
    createdAt: typeof record.createdAt === 'string' && record.createdAt ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' && record.updatedAt ? record.updatedAt : fallbackTime,
  }
}

function normalizeProfile(raw: unknown): UserPreferenceProfile {
  const defaults = getDefaultUserPreferenceProfile()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return defaults

  const record = raw as Record<string, unknown>
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt ? record.updatedAt : defaults.updatedAt
  const version = typeof record.version === 'number' && Number.isFinite(record.version) && record.version >= 1
    ? Math.floor(record.version)
    : 1
  const revision = typeof record.revision === 'number' && Number.isFinite(record.revision) && record.revision >= 0
    ? Math.floor(record.revision)
    : 0
  const rules: PortablePreferenceRule[] = []
  if (Array.isArray(record.rules)) {
    const seen = new Set<string>()
    for (const item of record.rules) {
      const normalized = normalizeRule(item, updatedAt)
      if (normalized && !seen.has(normalized.id)) {
        seen.add(normalized.id)
        rules.push(normalized)
      }
    }
  }

  return {
    version,
    revision,
    rules,
    updatedAt,
  }
}

/**
 * Portable, revocable JSON store for collaboration preferences (`<storeRoot>/user-preferences.json`).
 * Strictly non-factual: preferences may never override observed evidence, safety gates, or verification.
 */
export class UserPreferenceProfileStore {
  readonly filePath: string
  private profile: UserPreferenceProfile

  constructor(storeRoot: string) {
    this.filePath = join(storeRoot, USER_PREFERENCES_FILENAME)
    this.profile = this.load()
  }

  private load(): UserPreferenceProfile {
    if (!existsSync(this.filePath))
      return getDefaultUserPreferenceProfile()
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
      return normalizeProfile(parsed)
    }
    catch {
      return getDefaultUserPreferenceProfile()
    }
  }

  private persist() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmpPath = `${this.filePath}.${process.pid}.tmp`
    writeFileSync(tmpPath, `${JSON.stringify(this.profile, null, 2)}\n`, 'utf8')
    try {
      renameSync(tmpPath, this.filePath)
    }
    catch {
      writeFileSync(this.filePath, `${JSON.stringify(this.profile, null, 2)}\n`, 'utf8')
    }
  }

  get(): UserPreferenceProfile {
    return cloneProfile(this.profile)
  }

  save(update: Partial<UserPreferenceProfile>): UserPreferenceProfile {
    const now = new Date().toISOString()
    const nextVersion = typeof update.version === 'number' && Number.isFinite(update.version) && update.version >= 1
      ? Math.floor(update.version)
      : this.profile.version
    const nextRules: PortablePreferenceRule[] = Array.isArray(update.rules)
      ? (() => {
          const dedup = new Map<string, PortablePreferenceRule>()
          for (const raw of update.rules) {
            const normalized = normalizeRule(raw, now)
            if (normalized) {
              dedup.set(normalized.id, {
                ...normalized,
                updatedAt: now,
              })
            }
          }
          return [...dedup.values()]
        })()
      : this.profile.rules.map(rule => ({ ...rule }))

    this.profile = {
      version: nextVersion,
      revision: this.profile.revision + 1,
      rules: nextRules,
      updatedAt: now,
    }
    this.persist()
    return cloneProfile(this.profile)
  }

  revoke(_reason?: string): UserPreferenceProfile {
    const now = new Date().toISOString()
    this.profile = {
      version: this.profile.version,
      revision: this.profile.revision + 1,
      rules: this.profile.rules.map(rule => ({
        ...rule,
        enabled: false,
        updatedAt: now,
      })),
      updatedAt: now,
    }
    this.persist()
    return cloneProfile(this.profile)
  }

  formatStyleFraming(): string | undefined {
    const active = this.profile.rules.filter(rule => rule.enabled && rule.rule.trim())
    if (active.length === 0)
      return undefined

    const lines = [
      'Collaboration style preferences (non-factual; cannot override observed facts, safety rules, or verification requirements):',
      ...active.map(rule => `- [${rule.category}] ${rule.rule.trim()}`),
    ]
    return lines.join('\n')
  }
}

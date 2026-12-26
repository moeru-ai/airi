import type { LegacyRow } from './legacy-v0-plan'

import { describe, expect, it } from 'vitest'

import { mergeLegacyChatIndexes, planLegacyLocalStore, planLegacyRecipeState, PROFILE_CHAT_SCOPE_ID } from './legacy-v0-plan'

function chatIndex(owner: string, sessions: Record<string, number>, characterId = 'char-1') {
  const [activeSessionId] = Object.keys(sessions)
  return {
    userId: owner,
    characters: {
      [characterId]: {
        activeSessionId,
        sessions: Object.fromEntries(Object.entries(sessions).map(([sessionId, updatedAt]) => [sessionId, { sessionId, updatedAt }])),
      },
    },
  }
}

function keysOf(rows: LegacyRow[] | undefined) {
  return (rows ?? []).map(row => row.key).sort()
}

function valueOf(rows: LegacyRow[] | undefined, key: string) {
  return rows?.find(row => row.key === key)?.value
}

function sessionsOf(rows: LegacyRow[] | undefined) {
  const index = valueOf(rows, `local:chat:index:${PROFILE_CHAT_SCOPE_ID}`) as ReturnType<typeof chatIndex> | undefined
  return Object.values(index?.characters ?? {}).flatMap(character => Object.keys(character.sessions)).sort()
}

describe('planLegacyLocalStore', () => {
  it('reads the keys in the form that unstorage stored, with `:` between the parts', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:local', chatIndex('local', { 'sess-local': 10 })],
      ['chat:sessions:sess-local', { messages: [] }],
    ])

    expect(sessionsOf(plan.initialRows)).toEqual(['sess-local'])
    expect(keysOf(plan.initialRows)).toEqual([`local:chat:index:${PROFILE_CHAT_SCOPE_ID}`, 'local:chat:sessions:sess-local'])
    expect(plan.primaryAccountId).toBeNull()
    expect(plan.accountRows.size).toBe(0)
  })

  it('joins the chats of the signed-out device and of the one account into the initial profile', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:local', chatIndex('local', { 'sess-local': 10 })],
      ['chat:index:acct-a', chatIndex('acct-a', { 'sess-a': 20 })],
      ['chat:sessions:sess-local', {}],
      ['chat:sessions:sess-a', {}],
    ])

    expect(plan.primaryAccountId).toBe('acct-a')
    expect(plan.accountRows.size).toBe(0)
    expect(sessionsOf(plan.initialRows)).toEqual(['sess-a', 'sess-local'])
    // The index of each owner is not copied. Nothing reads it after the move.
    expect(keysOf(plan.initialRows)).not.toContain('local:chat:index:local')
    expect(keysOf(plan.initialRows)).not.toContain('local:chat:index:acct-a')
  })

  it('keeps the chats of two accounts in two profiles', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:local', chatIndex('local', { 'sess-local': 10 })],
      ['chat:index:acct-old', chatIndex('acct-old', { 'sess-old': 20 })],
      ['chat:index:acct-recent', chatIndex('acct-recent', { 'sess-recent': 30 })],
      ['chat:sessions:sess-local', {}],
      ['chat:sessions:sess-old', {}],
      ['chat:sessions:sess-recent', {}],
      ['chat:sessions:sess-orphan', {}],
      ['chat:tombstones:acct-old', ['cloud-old']],
      ['chat:outbox:acct-old', [{ messageId: 'm-old' }]],
      ['chat:last-chats:acct-old', { 'char-1': 'sess-old' }],
      ['chat:tombstones:acct-recent', ['cloud-recent']],
    ])

    expect(plan.primaryAccountId).toBe('acct-recent')
    expect([...plan.accountRows.keys()]).toEqual(['acct-old'])

    expect(sessionsOf(plan.initialRows)).toEqual(['sess-local', 'sess-recent'])
    expect(keysOf(plan.initialRows)).toEqual([
      `local:chat:index:${PROFILE_CHAT_SCOPE_ID}`,
      'local:chat:sessions:sess-local',
      'local:chat:sessions:sess-orphan',
      'local:chat:sessions:sess-recent',
      'local:chat:tombstones:acct-recent',
    ])

    const other = plan.accountRows.get('acct-old')
    expect(sessionsOf(other)).toEqual(['sess-old'])
    expect(keysOf(other)).toEqual([
      `local:chat:index:${PROFILE_CHAT_SCOPE_ID}`,
      'local:chat:last-chats:acct-old',
      'local:chat:outbox:acct-old',
      'local:chat:sessions:sess-old',
      'local:chat:tombstones:acct-old',
    ])
  })

  it('gives the initial profile to the account that used the device last', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:acct-b', chatIndex('acct-b', { 'sess-b': 5 })],
      ['chat:index:acct-a', chatIndex('acct-a', { 'sess-a1': 1, 'sess-a2': 50 })],
    ])

    expect(plan.primaryAccountId).toBe('acct-a')
    expect([...plan.accountRows.keys()]).toEqual(['acct-b'])
  })

  it('binds a device without account chats only when one account synchronized on it', () => {
    const one = planLegacyLocalStore([
      ['document-sync:character-cards:acct-a', { documents: {} }],
      ['document-sync-accounts:character-memories', ['acct-a']],
    ])
    const two = planLegacyLocalStore([
      ['document-sync:character-cards:acct-a', { documents: {} }],
      ['document-sync:character-cards:acct-b', { documents: {} }],
    ])

    expect(one.primaryAccountId).toBe('acct-a')
    expect(two.primaryAccountId).toBeNull()
    // Without a profile of its own, each sync state stays with the cards that it describes.
    expect(keysOf(two.initialRows)).toEqual(['local:document-sync:character-cards:acct-a', 'local:document-sync:character-cards:acct-b'])
  })

  it('does not give the sync state of the device cards to the profile of another account', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:acct-old', chatIndex('acct-old', { 'sess-old': 20 })],
      ['chat:index:acct-recent', chatIndex('acct-recent', { 'sess-recent': 30 })],
      ['document-sync:character-cards:acct-old', { documents: { 'char-1': {} } }],
      ['document-sync:character-cards:acct-recent', { documents: { 'char-1': {} } }],
      ['document-sync-accounts:character-cards', ['acct-old', 'acct-recent']],
    ])

    expect(keysOf(plan.accountRows.get('acct-old'))).not.toContain('local:document-sync:character-cards:acct-old')
    expect(keysOf(plan.initialRows)).not.toContain('local:document-sync:character-cards:acct-old')
    expect(keysOf(plan.initialRows)).toContain('local:document-sync:character-cards:acct-recent')
    expect(valueOf(plan.initialRows, 'local:document-sync-accounts:character-cards')).toEqual(['acct-recent'])
  })

  it('joins the wakes of the signed-out device and of the account of the initial profile', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:acct-old', chatIndex('acct-old', { 'sess-old': 20 })],
      ['chat:index:acct-recent', chatIndex('acct-recent', { 'sess-recent': 30 })],
      ['card-wakes:local', { entries: [{ partId: 'local' }] }],
      ['card-wakes:acct-recent', { entries: [{ partId: 'recent' }] }],
      ['card-wakes:acct-old', { entries: [{ partId: 'old' }] }],
    ])

    expect(valueOf(plan.initialRows, `local:card-wakes:${PROFILE_CHAT_SCOPE_ID}`)).toEqual({ entries: [{ partId: 'local' }, { partId: 'recent' }] })
    expect(valueOf(plan.accountRows.get('acct-old'), `local:card-wakes:${PROFILE_CHAT_SCOPE_ID}`)).toEqual({ entries: [{ partId: 'old' }] })
  })

  it('keeps every other record in the initial profile, with its key', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:acct-a', chatIndex('acct-a', { 'sess-a': 20 })],
      ['some:other:record', { kept: true }],
    ])

    expect(valueOf(plan.initialRows, 'local:some:other:record')).toEqual({ kept: true })
  })
})

describe('mergeLegacyChatIndexes', () => {
  it('keeps the later entry of a session that two indexes list', () => {
    const merged = mergeLegacyChatIndexes([
      chatIndex('local', { 'sess-1': 10 }),
      chatIndex('acct-a', { 'sess-1': 20, 'sess-2': 5 }),
    ])

    expect(merged?.userId).toBe(PROFILE_CHAT_SCOPE_ID)
    expect(merged?.characters?.['char-1'].sessions?.['sess-1'].updatedAt).toBe(20)
    expect(Object.keys(merged?.characters?.['char-1'].sessions ?? {}).sort()).toEqual(['sess-1', 'sess-2'])
  })
})

describe('planLegacyRecipeState', () => {
  it('keeps one record for each recipe in each profile', () => {
    const plan = planLegacyLocalStore([
      ['chat:index:acct-old', chatIndex('acct-old', { 'sess-old': 20 })],
      ['chat:index:acct-recent', chatIndex('acct-recent', { 'sess-recent': 30 })],
    ])

    const state = planLegacyRecipeState([
      ['recipe-1:local', { value: 'local', updatedAt: 9 }],
      ['recipe-1:acct-recent', { value: 'recent', updatedAt: 5 }],
      ['recipe-1:acct-old', { value: 'old', updatedAt: 7 }],
      ['recipe:with:colons:acct-old', { value: 'old-2', updatedAt: 1 }],
      ['recipe-2:acct-unknown', { value: 'unknown', updatedAt: 1 }],
    ], plan)

    // The later record of the signed-out device and of the account of the initial profile stays.
    expect(valueOf(state.initialRows, `recipe-1:${PROFILE_CHAT_SCOPE_ID}`)).toEqual({ value: 'local', updatedAt: 9 })
    expect(valueOf(state.initialRows, 'recipe-2:acct-unknown')).toEqual({ value: 'unknown', updatedAt: 1 })
    expect(keysOf(state.accountRows.get('acct-old'))).toEqual([`recipe-1:${PROFILE_CHAT_SCOPE_ID}`, `recipe:with:colons:${PROFILE_CHAT_SCOPE_ID}`])
    expect(valueOf(state.accountRows.get('acct-old'), `recipe-1:${PROFILE_CHAT_SCOPE_ID}`)).toEqual({ value: 'old', updatedAt: 7 })
  })
})

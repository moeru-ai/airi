/**
 * Plans where the records of the v0 storage go in the profile layout.
 *
 * v0 kept one chat space for each account that signed in on the device, and one more for the signed-out device.
 * A profile has one chat space and binds to one account at most. So each account gets its own profile, and the chats of
 * two accounts never share a profile.
 *
 * v0 wrote these records through unstorage. unstorage changes each `/` of a key to `:` before it stores the key, so
 * `local:chat/index/<owner>` is stored as `chat:index:<owner>`. Every key in this file has the stored form.
 */

/** The chat space of a profile. Each profile has exactly one. */
export const PROFILE_CHAT_SCOPE_ID = 'profile'

/** The owner that v0 gave to the records of a signed-out device. */
const SIGNED_OUT_OWNER = 'local'

const CHAT_INDEX_PREFIX = 'chat:index:'
const CHAT_SESSION_PREFIX = 'chat:sessions:'
const CARD_WAKES_PREFIX = 'card-wakes:'
const DOCUMENT_SYNC_STATE_PREFIX = 'document-sync:'
const DOCUMENT_SYNC_ACCOUNTS_PREFIX = 'document-sync-accounts:'

/**
 * The records that the app still reads by account ID. The cloud sync of chats reads the first two by the signed-in
 * account. The last one keeps the signed-out owner too. Their keys stay as they are.
 */
const ACCOUNT_KEYED_PREFIXES = ['chat:tombstones:', 'chat:outbox:', 'chat:last-chats:'] as const

/** One row of a key-value object store. `key` is the full key of the row. */
export interface LegacyRow {
  key: string
  value: unknown
}

/** The index of the sessions of one owner, as v0 stored it. */
export interface LegacyChatIndex {
  userId?: string
  characters?: Record<string, {
    activeSessionId?: string
    sessions?: Record<string, { updatedAt?: number, [key: string]: unknown }>
  }>
}

/** Where each record of the v0 `local` storage goes. */
export interface LegacyLocalPlan {
  /** The account that the initial profile binds to. `null` when v0 names no account, or cannot choose one. */
  primaryAccountId: string | null
  /** Rows of `sync_meta` in the initial profile. */
  initialRows: LegacyRow[]
  /** Rows of `sync_meta` in the profile of each other account that has chats on this device. */
  accountRows: Map<string, LegacyRow[]>
}

/** Where each record of the v0 recipe storage goes. Each row belongs to the `recipe_state` store. */
export interface LegacyRecipeStatePlan {
  initialRows: LegacyRow[]
  accountRows: Map<string, LegacyRow[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The part of the key after the prefix, or `undefined` when the key is of another family. */
function ownerAfter(subKey: string, prefix: string): string | undefined {
  if (!subKey.startsWith(prefix))
    return undefined
  const owner = subKey.slice(prefix.length)
  return owner.length > 0 ? owner : undefined
}

/** A sync state key is `document-sync:<feature>:<account>`. */
function documentSyncStateOwner(subKey: string): string | undefined {
  const rest = ownerAfter(subKey, DOCUMENT_SYNC_STATE_PREFIX)
  if (!rest)
    return undefined
  const separator = rest.indexOf(':')
  if (separator <= 0 || separator === rest.length - 1)
    return undefined
  return rest.slice(separator + 1)
}

function sessionIdsOf(index: LegacyChatIndex): string[] {
  if (!isRecord(index.characters))
    return []
  return Object.values(index.characters).flatMap(character => Object.keys(character?.sessions ?? {}))
}

/** When the owner last used a session, in milliseconds since the Unix epoch. `-1` for an index without sessions. */
function lastActivityOf(index: LegacyChatIndex): number {
  if (!isRecord(index.characters))
    return -1
  let latest = -1
  for (const character of Object.values(index.characters)) {
    for (const meta of Object.values(character?.sessions ?? {})) {
      if (typeof meta?.updatedAt === 'number' && meta.updatedAt > latest)
        latest = meta.updatedAt
    }
  }
  return latest
}

/**
 * Joins the indexes of several owners into the one index of a profile.
 * For a session that two indexes list, the entry with the later `updatedAt` stays.
 */
export function mergeLegacyChatIndexes(indexes: readonly LegacyChatIndex[]): LegacyChatIndex | null {
  if (indexes.length === 0)
    return null

  const mergedCharacters: NonNullable<LegacyChatIndex['characters']> = {}
  for (const index of indexes) {
    if (!isRecord(index?.characters))
      continue
    for (const [characterId, characterIndex] of Object.entries(index.characters)) {
      const existing = mergedCharacters[characterId] ?? { activeSessionId: characterIndex.activeSessionId, sessions: {} }
      const mergedSessions = { ...existing.sessions }
      for (const [sessionId, meta] of Object.entries(characterIndex.sessions ?? {})) {
        const current = mergedSessions[sessionId]
        const currentUpdatedAt = typeof current?.updatedAt === 'number' ? current.updatedAt : -1
        const nextUpdatedAt = typeof meta?.updatedAt === 'number' ? meta.updatedAt : -1
        if (!current || nextUpdatedAt >= currentUpdatedAt)
          mergedSessions[sessionId] = meta
      }
      mergedCharacters[characterId] = {
        activeSessionId: characterIndex.activeSessionId || existing.activeSessionId,
        sessions: mergedSessions,
      }
    }
  }

  return {
    userId: PROFILE_CHAT_SCOPE_ID,
    characters: mergedCharacters,
  }
}

/**
 * Chooses the account of the initial profile.
 *
 * The cards, memories, and connections of v0 belonged to the device, so they cannot follow one account. They stay in
 * the initial profile. The account that used the device last gets that profile, so its owner keeps them after the
 * upgrade. A device without account chats binds only when exactly one account synchronized on it.
 */
function pickPrimaryAccount(
  chatIndexes: ReadonlyMap<string, LegacyChatIndex>,
  syncedAccounts: ReadonlySet<string>,
): string | null {
  const ranked = [...chatIndexes.entries()]
    .filter(([owner]) => owner !== SIGNED_OUT_OWNER)
    .map(([owner, index]) => ({ owner, at: lastActivityOf(index) }))
    .sort((left, right) => right.at - left.at || left.owner.localeCompare(right.owner))
  if (ranked.length > 0)
    return ranked[0].owner
  return syncedAccounts.size === 1 ? [...syncedAccounts][0] : null
}

/** One record holds every wake of an owner. The joined record holds the wakes of all given records. */
function mergeCardWakes(records: readonly unknown[]): { entries: unknown[] } {
  return {
    entries: records.flatMap(record => isRecord(record) && Array.isArray(record.entries) ? record.entries : []),
  }
}

/**
 * Plans the move of the v0 `local` storage.
 *
 * Before:
 * - `chat:index:local`, `chat:index:<account A>`, `chat:index:<account B>` in one store
 *
 * After, when account A used the device last:
 * - The initial profile binds to account A. It holds one index with the sessions of `local` and of account A.
 * - A second profile binds to account B. It holds one index with the sessions of account B.
 *
 * @param entries - Each record as `[key, value]`. The key has no `airi-local:` base.
 */
export function planLegacyLocalStore(entries: ReadonlyArray<readonly [subKey: string, value: unknown]>): LegacyLocalPlan {
  const chatIndexes = new Map<string, LegacyChatIndex>()
  const syncedAccounts = new Set<string>()

  for (const [subKey, value] of entries) {
    const indexOwner = ownerAfter(subKey, CHAT_INDEX_PREFIX)
    if (indexOwner && isRecord(value))
      chatIndexes.set(indexOwner, value as LegacyChatIndex)

    const stateOwner = documentSyncStateOwner(subKey)
    if (stateOwner)
      syncedAccounts.add(stateOwner)

    if (subKey.startsWith(DOCUMENT_SYNC_ACCOUNTS_PREFIX) && Array.isArray(value)) {
      for (const accountId of value) {
        if (typeof accountId === 'string' && accountId.trim())
          syncedAccounts.add(accountId.trim())
      }
    }
  }

  const primaryAccountId = pickPrimaryAccount(chatIndexes, syncedAccounts)
  const otherAccounts = new Set([...chatIndexes.keys()].filter(owner => owner !== SIGNED_OUT_OWNER && owner !== primaryAccountId))
  const ownsInitialProfile = (owner: string) => owner === SIGNED_OUT_OWNER || owner === primaryAccountId

  const sessionOwners = new Map<string, Set<string>>()
  for (const [owner, index] of chatIndexes) {
    for (const sessionId of sessionIdsOf(index)) {
      const owners = sessionOwners.get(sessionId) ?? new Set<string>()
      owners.add(owner)
      sessionOwners.set(sessionId, owners)
    }
  }

  const initialRows: LegacyRow[] = []
  const accountRows = new Map<string, LegacyRow[]>([...otherAccounts].map(accountId => [accountId, []]))
  const initialCardWakes: unknown[] = []
  const rowOf = (subKey: string, value: unknown): LegacyRow => ({ key: `local:${subKey}`, value })

  for (const [subKey, value] of entries) {
    // The indexes are joined below, one for each profile.
    if (ownerAfter(subKey, CHAT_INDEX_PREFIX))
      continue

    const sessionId = ownerAfter(subKey, CHAT_SESSION_PREFIX)
    if (sessionId) {
      const owners = sessionOwners.get(sessionId)
      // A session that no index lists stays in the initial profile, so no record is lost.
      if (!owners || [...owners].some(owner => !otherAccounts.has(owner)))
        initialRows.push(rowOf(subKey, value))
      for (const owner of owners ?? []) {
        if (otherAccounts.has(owner))
          accountRows.get(owner)!.push(rowOf(subKey, value))
      }
      continue
    }

    const wakesOwner = ownerAfter(subKey, CARD_WAKES_PREFIX)
    if (wakesOwner) {
      if (otherAccounts.has(wakesOwner))
        accountRows.get(wakesOwner)!.push(rowOf(`${CARD_WAKES_PREFIX}${PROFILE_CHAT_SCOPE_ID}`, mergeCardWakes([value])))
      else if (ownsInitialProfile(wakesOwner))
        initialCardWakes.push(value)
      else
        initialRows.push(rowOf(subKey, value))
      continue
    }

    const accountKeyedPrefix = ACCOUNT_KEYED_PREFIXES.find(prefix => subKey.startsWith(prefix))
    if (accountKeyedPrefix) {
      const owner = ownerAfter(subKey, accountKeyedPrefix)
      if (owner && otherAccounts.has(owner))
        accountRows.get(owner)!.push(rowOf(subKey, value))
      else
        initialRows.push(rowOf(subKey, value))
      continue
    }

    const stateOwner = documentSyncStateOwner(subKey)
    if (stateOwner) {
      // The state lists the documents that the device and the account agreed on. The profile of another account
      // starts without those documents, and a state would report each of them as deleted on this device.
      if (!otherAccounts.has(stateOwner))
        initialRows.push(rowOf(subKey, value))
      continue
    }

    if (subKey.startsWith(DOCUMENT_SYNC_ACCOUNTS_PREFIX) && Array.isArray(value)) {
      initialRows.push(rowOf(subKey, value.filter(accountId => typeof accountId !== 'string' || !otherAccounts.has(accountId))))
      continue
    }

    initialRows.push(rowOf(subKey, value))
  }

  const initialIndex = mergeLegacyChatIndexes([...chatIndexes.entries()].filter(([owner]) => ownsInitialProfile(owner)).map(([, index]) => index))
  if (initialIndex)
    initialRows.push(rowOf(`${CHAT_INDEX_PREFIX}${PROFILE_CHAT_SCOPE_ID}`, initialIndex))
  if (initialCardWakes.length > 0)
    initialRows.push(rowOf(`${CARD_WAKES_PREFIX}${PROFILE_CHAT_SCOPE_ID}`, mergeCardWakes(initialCardWakes)))

  for (const accountId of otherAccounts) {
    const index = mergeLegacyChatIndexes([chatIndexes.get(accountId)!])
    if (index)
      accountRows.get(accountId)!.push(rowOf(`${CHAT_INDEX_PREFIX}${PROFILE_CHAT_SCOPE_ID}`, index))
  }

  return { primaryAccountId, initialRows, accountRows }
}

/**
 * Plans the move of the v0 recipe storage. v0 kept one record for each recipe and owner, with the key
 * `<recipe>:<owner>`. A profile keeps one record for each recipe, with the key `<recipe>:profile`.
 *
 * When the signed-out device and the account of the initial profile both have a record, the later one stays.
 */
export function planLegacyRecipeState(
  entries: ReadonlyArray<readonly [key: string, value: unknown]>,
  plan: Pick<LegacyLocalPlan, 'primaryAccountId' | 'accountRows'>,
): LegacyRecipeStatePlan {
  const initialRows: LegacyRow[] = []
  const accountRows = new Map<string, LegacyRow[]>([...plan.accountRows.keys()].map(accountId => [accountId, []]))
  const initialByRecipe = new Map<string, { value: unknown, updatedAt: number }>()

  for (const [key, value] of entries) {
    const separator = key.lastIndexOf(':')
    const recipeId = separator > 0 ? key.slice(0, separator) : undefined
    const owner = separator > 0 ? key.slice(separator + 1) : undefined
    if (!recipeId || !owner) {
      initialRows.push({ key, value })
      continue
    }

    if (accountRows.has(owner)) {
      accountRows.get(owner)!.push({ key: `${recipeId}:${PROFILE_CHAT_SCOPE_ID}`, value })
      continue
    }

    if (owner !== SIGNED_OUT_OWNER && owner !== plan.primaryAccountId) {
      initialRows.push({ key, value })
      continue
    }

    const updatedAt = isRecord(value) && typeof value.updatedAt === 'number' ? value.updatedAt : -1
    const current = initialByRecipe.get(recipeId)
    if (!current || updatedAt >= current.updatedAt)
      initialByRecipe.set(recipeId, { value, updatedAt })
  }

  for (const [recipeId, { value }] of initialByRecipe)
    initialRows.push({ key: `${recipeId}:${PROFILE_CHAT_SCOPE_ID}`, value })

  return { initialRows, accountRows }
}

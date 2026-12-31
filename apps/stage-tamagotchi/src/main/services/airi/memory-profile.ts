import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { WebContents } from 'electron'

import type { ElectronAuthSessionSnapshot } from '../../../shared/eventa'
import type { I18n } from '../../libs/i18n'
import type { MemoryHost } from './memory-host'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { formationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import { persistedTurnSchema } from '@proj-airi/stage-shared/memory-formation'
import { app, dialog } from 'electron'

import * as v from 'valibot'

import { memoryConfirmation } from './memory-confirm'
import { ConversationJournal } from './memory-conversation'
import { memoryPartition } from './memory-process'

function conversationDirectory(id: string) {
  // Leave room for the SQLite journal suffix on Windows. The policy still uses the full partition digest.
  return join(app.getPath('userData'), 'memory', id.slice(0, 40))
}

// This function runs in an isolated world. It uses only browser globals and reads committed IndexedDB rows.
async function readConversation(user?: string, assistant?: string, retirement?: { scope: FormationScope, whole: boolean }, requested?: string) {
  const open = (name: string) => new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  const get = (tx: IDBTransaction, store: string, key: string) => new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
    const request = tx.objectStore(store).get(key)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  const device = await open('device')
  let profile
  try {
    const tx = device.transaction(['device_settings', 'profiles'])
    const id = (await get(tx, 'device_settings', 'meta/active-profile-id'))?.value
    if (typeof id !== 'string')
      return
    profile = await get(tx, 'profiles', id)
    if (!profile || profile.id !== id)
      return
  }
  finally {
    device.close()
  }
  const db = await open(`profile-${profile.id}`)
  try {
    const tx = db.transaction(['settings', 'sync_meta', 'characters'])
    if (retirement) {
      const { scope, whole } = retirement
      const stored = (await get(tx, 'sync_meta', `local:chat:sessions:${scope.session}`))?.value as { meta?: Record<string, unknown> } | undefined
      if (whole ? !!stored : !stored || stored.meta?.characterId !== scope.character || stored.meta.sessionId !== scope.session || stored.meta.userId !== scope.user)
        return
      return { profile: profile.id, account: profile.boundAccountId, scope }
    }
    const card = await get(tx, 'settings', 'card.active-id')
    if (!card || card.deletedAt || typeof card.value !== 'string')
      return
    const character = card.value
    const row = await get(tx, 'characters', character)
    if (!row || row.deletedAt)
      return
    const index = (await get(tx, 'sync_meta', 'local:chat:index:profile'))?.value as {
      userId: string
      characters: Record<string, { activeSessionId: string, sessions: Record<string, unknown> }>
    } | undefined
    if (index?.userId !== 'profile')
      return
    const current = index.characters[character]
    // Chat selects a session per window. The index holds the default for new windows.
    const session = requested ?? current?.activeSessionId
    if (!session || !current?.sessions[session])
      return
    const record = (await get(tx, 'sync_meta', `local:chat:sessions:${session}`))?.value as {
      meta: Record<string, unknown>
      messages: Record<string, unknown>[]
    } | undefined
    const meta = record?.meta
    if (!meta || meta.userId !== index.userId || meta.sessionId !== session || meta.characterId !== character
      || meta.hidden || meta.recipeId || meta.task || meta.parentSessionId || meta.imported || meta.archivedAt || (Array.isArray(meta.bindings) && meta.bindings.length)) {
      return
    }
    const selection = { profile: profile.id, account: profile.boundAccountId, scope: { user: index.userId, character, session } }
    if (!user)
      return selection
    const messages = record?.messages ?? []
    if (!assistant) {
      const last = messages.at(-1)
      if (last?.id !== user || last.role !== 'user' || last.notice || last.sentByCard || typeof last.content !== 'string')
        return
      return { ...selection, query: last.content }
    }
    const question = messages.at(-2)
    const answer = messages.at(-1)
    if (question?.id !== user || question.role !== 'user' || question.notice || question.sentByCard
      || answer?.id !== assistant || answer.role !== 'assistant' || answer.interrupted || answer.proactive || typeof answer.content !== 'string') {
      return
    }
    return {
      ...selection,
      turn: {
        userMessage: { id: user, text: question.content, at: question.createdAt },
        assistantMessage: { id: assistant, at: answer.completedAt },
      },
      reply: answer.content,
    }
  }
  finally {
    db.close()
  }
}

const snapshot = v.object({
  profile: v.pipe(v.string(), v.nonEmpty()),
  account: v.nullable(v.string()),
  scope: formationScope,
  turn: v.optional(persistedTurnSchema),
  reply: v.optional(v.string()),
  query: v.optional(v.string()),
})

export function verifiedProfile(value: unknown, auth: ElectronAuthSessionSnapshot) {
  const result = v.safeParse(snapshot, value)
  if (!result.success)
    return
  const { profile, account, scope } = result.output
  if (account === null) {
    if (auth.user || auth.session || auth.token || auth.needsLogin)
      return
  }
  else if (!account || auth.user?.id !== account || auth.session?.userId !== account || !auth.token || auth.needsLogin
    || auth.sessionVersion <= 0 || auth.verifiedSessionVersion !== auth.sessionVersion) {
    return
  }
  const id = createHash('sha256').update(JSON.stringify([profile, account, scope.character, scope.session])).digest('hex')
  return { ...result.output, id }
}

/** Recheck the active device profile and chat before each operation, including the commit hint. */
export class MemoryProfile {
  #approvalVersion = 0
  #approval?: { key: string, allowed: boolean }
  #selected?: string
  #session?: string
  #surface?: WebContents
  #epoch = 0

  constructor(private host: MemoryHost, private digest: string, private i18n: I18n, private auth: () => ElectronAuthSessionSnapshot) {}

  resetApproval() {
    this.#approvalVersion++
    this.#approval = undefined
  }

  async approve(generation: string, endpoint: string, model: string, identity: string) {
    const key = JSON.stringify([generation, endpoint, model, identity])
    if (this.#approval?.key === key)
      return this.#approval.allowed
    this.resetApproval()
    const version = this.#approvalVersion
    const result = await dialog.showMessageBox({
      type: 'question',
      message: this.i18n.t('settings.pages.modules.memory-long-term.local.allow-provider'),
      detail: [endpoint, model, this.i18n.t('settings.pages.modules.memory-long-term.local.provider')].join('\n'),
      buttons: [this.i18n.t('settings.pages.modules.memory-long-term.management.cancel'), this.i18n.t('settings.pages.modules.memory-long-term.local.apply')],
      defaultId: 0,
      cancelId: 0,
    })
    if (version !== this.#approvalVersion)
      return false
    this.#approval = { key, allowed: result.response === 1 }
    return this.#approval.allowed
  }

  async approveTool(action: string) {
    const version = this.#approvalVersion
    const result = await dialog.showMessageBox({
      type: 'question',
      message: this.i18n.t('settings.pages.modules.memory-long-term.local.allow-tool'),
      detail: action,
      buttons: [this.i18n.t('settings.pages.modules.memory-long-term.management.cancel'), this.i18n.t('settings.pages.modules.memory-long-term.local.apply')],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1 && version === this.#approvalVersion
  }

  async matchesTurn(sender: WebContents, user: string, query: string) {
    const record = await this.read(sender, user).catch(() => undefined)
    return !!record && record.id === this.#selected && record.query === query
  }

  clear() {
    this.resetApproval()
    this.#epoch++
    this.#session = undefined
    this.#selected = undefined
    this.#surface = undefined
    return this.host.bind()
  }

  async retire(sender: WebContents, scope: FormationScope, ids: string[], whole = false) {
    if (!v.is(formationScope, scope) || scope.user !== 'profile' || typeof whole !== 'boolean' || !Array.isArray(ids)
      || ids.length > 64 || ids.some(id => typeof id !== 'string' || !/^[\w-]{1,96}$/u.test(id))) {
      return
    }
    const selected = await this.read(sender, undefined, undefined, { scope, whole })
    if (!selected)
      return
    const { id } = selected
    const directory = conversationDirectory(id)
    if (!existsSync(directory))
      return
    if (whole) {
      // Keep the tombstone outside the partition so restoring old files cannot reactivate it.
      const stopped = this.#selected === id ? this.clear() : undefined
      await writeFile(`${directory}.retired`, '', { flush: true, mode: 0o600 })
      await stopped
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
      return
    }
    if (this.#selected === id)
      return this.host.retire(scope, ids)
    const journal = new ConversationJournal(scope, join(directory, 'receipts'))
    await journal.retire(ids)
  }

  async read(sender: WebContents, user?: string, assistant?: string, retirement?: { scope: FormationScope, whole: boolean }, session = this.#session) {
    const epoch = this.#epoch
    const code = `(${readConversation.toString()})(...${JSON.stringify([user, assistant, retirement, session])})`
    const value: unknown = await sender.executeJavaScriptInIsolatedWorld(822, [{ code }])
    if (epoch === this.#epoch)
      return verifiedProfile(value, this.auth())
  }

  async selectForStatus(sender: WebContents, windowSession?: string) {
    // A character change can clear the host before the card is persisted. Recover
    // from the window selection without replacing a conversation already in use.
    await this.select(sender, this.#session ?? windowSession)
  }

  async select(sender: WebContents, session?: string) {
    if (session !== undefined && (typeof session !== 'string' || !/^[\w-]{1,96}$/u.test(session)))
      throw new Error('Invalid conversation selection')
    const epoch = this.#epoch
    const selected = await this.read(sender, undefined, undefined, undefined, session).catch(() => undefined)
    if (epoch !== this.#epoch)
      throw new Error('Memory selection expired')
    if (!selected) {
      if (this.#selected)
        this.clear()
      return
    }
    const { scope, id } = selected
    if (this.#selected === id) {
      this.#surface = sender
      void this.host.resume()
      return
    }
    this.clear()
    const version = this.#epoch
    const profile = conversationDirectory(id)
    if (existsSync(`${profile}.retired`))
      return
    const { partition, settings } = memoryPartition({
      root: join(process.resourcesPath, 'memory-runtime'),
      service: join(process.resourcesPath, 'memory-host', 'memory-service.mjs'),
      application: true,
      digest: this.digest,
      profile,
    }, scope, id, memoryConfirmation(this.i18n))
    const prior = await settings.read()
    if (version !== this.#epoch || existsSync(`${profile}.retired`))
      throw new Error('Memory selection expired')
    const journal = partition.journal = new ConversationJournal(scope, join(profile, 'receipts'))
    partition.committed = async (user, assistant, proof) => {
      if (!this.#surface || this.#surface.isDestroyed())
        return
      const record = await this.read(this.#surface, user, assistant)
      if (record?.id !== id || !record.turn || !record.reply || !proof || proof.text !== record.turn.userMessage.text || proof.reply !== record.reply || version !== this.#epoch)
        return
      const { userMessage, assistantMessage } = record.turn
      return journal.record(user, assistant, { user, content: userMessage.text, reply: record.reply, at: userMessage.at, completed: assistantMessage.at })
    }
    this.#surface = sender
    this.#session = scope.session
    this.#selected = id
    void this.host.bind(partition, prior?.withdrawalPending, prior?.policy)
  }
}

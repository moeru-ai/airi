import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'

import type { Audit, EmptyReason, Evidence, MutationResult, Proof, Recall, RecallResult, Revision, Scope, Span, State } from './contracts'
import type { Candidate } from './evidence'
import type { CommittedTurn, FormationAdmission, FormationControl, FormationHealth, FormationReceipt, FormationScope, FormationStatus } from './formation-contract'
import type { FormationPause } from './formation-lifecycle'
import type { FormationReceiptQuery, FormationReconcile } from './formation-reconcile'
// eslint-disable-next-line no-restricted-syntax -- Use the pinned native ESM entry and its declaration.
import type { CatalogPort, FormationEpisodeLookup, Pointer, Selector, Source } from './intelligence-profile.mjs'
import type { ManagementMutation, ManagementReceipt, ManagementRequest, ManagementResult } from './management-contract'
import type { Denial } from './suppression'
import type { KeyMode } from './vault'
import type { Embedder, Vector } from './vectors'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync as SQLite } from 'node:sqlite'

import { is, parse, safeParse } from 'valibot'

import { authorityFailure, recallSchema, revisionSchema, scopeSchema } from './contracts'
import { canonical, containsProtectedDetails, containsTerm, queryTerms, validateCandidates, validateRevision, validSpan } from './evidence'
import { formationAdmissionSchema, formationControlSchema, formationLimits, formationScope } from './formation-contract'
import { assertionRevision, extractAssertion, formationQuestion, matchesPreferenceType } from './formation-extraction'
import { formationPauseSchema } from './formation-lifecycle'
import { formationReceiptQuerySchema, formationReconcileSchema } from './formation-reconcile'
import { ManagementCatalog } from './management-catalog'
import { managementLimits, managementRequestSchema } from './management-contract'
import { migrate } from './migrations'
import { SuppressionLedger } from './suppression'
import { Vault } from './vault'
import { DenseIndex, quantize, vectorProfile } from './vectors'

type Row = Record<string, SQLOutputValue>

interface AliasWitnesses {
  terms: string[]
  rows: Row[]
}

const view = `FROM revisions r JOIN items i USING (user, character, item)
  JOIN events e USING (user, character, event)
  WHERE r.user = ? AND (r.character = ? OR (? AND r.character = '*'))
  AND i.classification = 'ordinary' AND r.valid_from <= ?
  AND (CASE WHEN ? THEN r.valid_to IS NULL OR r.valid_to > ? ELSE r.valid_to IS NULL END)`

function connect(path: string): DatabaseSync {
  const db = new SQLite(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY; PRAGMA secure_delete = ON; PRAGMA cache_size = -512; PRAGMA wal_autocheckpoint = 128')
    db.function('management_quote', { deterministic: true }, (source, start, end) =>
      typeof source === 'string' && typeof start === 'number' && typeof end === 'number'
        ? canonical(source.slice(start, end))
        : '')
    return db
  }
  catch (error) {
    db.close()
    throw error
  }
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  }
  catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function fields(scope: Scope): [string, string] {
  return [scope.user, scope.character]
}

function evidenceFrom(row: Row, span = [Number(row.span_begin), Number(row.span_end)] satisfies Span, validated?: Revision): Evidence | undefined {
  if (typeof row.source !== 'string' || typeof row.payload !== 'string' || !validSpan(row.source, span))
    return
  const record = validated ?? parse(revisionSchema, JSON.parse(row.payload))
  if (record.source.text !== row.source || (record.item.startsWith('formed-') && containsProtectedDetails(row.source)))
    return
  return {
    scope: { user: String(row.user), character: String(row.character) },
    item: String(row.item),
    revision: Number(row.revision),
    event: String(row.event),
    span,
    quote: row.source.slice(...span),
    claim: record.claim,
    rank: 0,
  }
}

function revisionTime(row: Row, record: Revision): NonNullable<Evidence['temporal']> {
  return { observedAt: record.source.at, validFrom: Number(row.valid_from), validTo: row.valid_to === null ? null : Number(row.valid_to), ...(record.episode?.eventDate ? { eventDate: record.episode.eventDate.date } : {}) }
}

/** Enumerate ASCII name-boundary substrings within a bounded lookup budget. */
function boundedAliasTerms(query: string): string[] | undefined {
  if (!/^[\x20-\x7E]{1,256}$/u.test(query))
    return
  const terms = new Set<string>()
  const word = /\w/iu
  for (let start = 0; start < query.length; start++) {
    if (start > 0 && word.test(query[start - 1]))
      continue
    for (let end = start + 1; end <= Math.min(query.length, start + 160); end++) {
      if (end < query.length && word.test(query[end]))
        continue
      const term = query.slice(start, end).trim()
      if (term)
        terms.add(term)
      if (terms.size > 256)
        return
    }
  }
  return [...terms]
}

/** The worker is the sole owner of a catalog, its suppression ledger, and all derived indexes. */
export class Store {
  #owner: DatabaseSync
  #db: DatabaseSync
  #ledger: SuppressionLedger
  #vault: Vault
  #dense = new DenseIndex()
  #statements = new Map<string, StatementSync>()
  #aliasDirectory?: { user: string, character: string, catalog: number, from: number, until: number, groups: Map<string, AliasWitnesses> }
  #aliasVocabulary?: { catalog: number, entries: string[] }
  #directory: string
  #generation: number
  #profile: string
  #managementNonce = randomUUID()

  constructor(directory: string, generation: number, keyMode: KeyMode, interpreted = false) {
    this.#directory = directory
    this.#generation = generation
    this.#profile = interpreted ? `${vectorProfile}/original-text` : vectorProfile
    this.#owner = new SQLite(join(directory, 'owner.sqlite'))
    let db: DatabaseSync | undefined
    let vault: Vault | undefined
    let ledger: SuppressionLedger | undefined
    try {
      this.#owner.exec('BEGIN EXCLUSIVE')
      const path = join(directory, 'memory.sqlite')
      const journal = join(directory, 'suppression.sqlite')
      if (existsSync(path) && !existsSync(journal))
        throw new Error('suppression-journal-missing')
      vault = new Vault(directory, keyMode, existsSync(path) || existsSync(journal))
      ledger = new SuppressionLedger(journal, vault)
      db = connect(path)
      this.#db = db
      this.#vault = vault
      this.#ledger = ledger
      this.#initialize(db)
      if (Number(db.prepare('SELECT fence FROM formation_state').get()?.fence) > ledger.formationFence)
        throw new Error('formation-fence-regressed')
      this.#recoverManagementForgets()
      this.#formationExpire()
      this.#reloadVectors()
    }
    catch (error) {
      db?.close()
      ledger?.close()
      vault?.close()
      this.#owner.close()
      throw error
    }
  }

  state(): State {
    const row = this.#statement('SELECT * FROM state').get()!
    return {
      catalog: Number(row.catalog),
      policy: Number(row.policy),
      deletion: Number(row.deletion),
      routeEpoch: Number(row.route_epoch),
      generation: this.#generation,
    }
  }

  changePolicy(enabled: boolean): MutationResult {
    this.#statement('UPDATE state SET policy = policy + 1, global_enabled = ?').run(Number(enabled))
    return { state: this.state() }
  }

  changeRoute(): MutationResult {
    this.#db.exec('UPDATE state SET route_epoch = route_epoch + 1')
    return { state: this.state() }
  }

  /** The asserted fact supplies its own exact evidence. Promotion reuses a current scoped source. */
  async write(scope: Scope, supplied: Revision, embedder?: Embedder, promote?: true, interrupt?: () => never, checkpoint?: () => void): Promise<MutationResult> {
    const input = parse(revisionSchema, supplied)
    if (!is(scopeSchema, scope) || scope.character === '*')
      throw new Error('invalid-scope')
    validateRevision(input)
    if (promote) {
      const origin = this.#current(scope, input.item)
      if (!origin || origin.valid_to !== null || input.classification !== 'ordinary' || input.kind !== 'fact'
        || !origin.payload || !this.#globalEnabled()) {
        throw new Error('promotion-not-authorized')
      }
      const original = parse(revisionSchema, JSON.parse(String(origin.payload)))
      if (JSON.stringify(original.source) !== JSON.stringify(input.source) || JSON.stringify(original.quote) !== JSON.stringify(input.quote)
        || JSON.stringify(original.claim) !== JSON.stringify(input.claim)
        || JSON.stringify(original.entities) !== JSON.stringify(input.entities)
        || JSON.stringify(original.relations) !== JSON.stringify(input.relations)) {
        throw new Error('promotion-source-mismatch')
      }
      scope = { user: scope.user, character: '*' }
    }

    const fingerprint = this.#vault.fingerprint('operation', input)
    const prior = this.#statement('SELECT * FROM operations WHERE user = ? AND character = ? AND operation = ?')
      .get(...fields(scope), input.operation)
    if (prior) {
      if (!Buffer.from(prior.fingerprint as Uint8Array).equals(fingerprint))
        throw new Error('operation-id-reused')
      return { state: this.state(), revision: Number(prior.revision) }
    }

    const quote = input.source.text.slice(...input.quote)
    const key = this.#quoteKey(scope.user, quote)
    if (this.#ledger.denies(scope, input.item, key))
      throw new Error('memory-suppressed')
    const current = this.#current(scope, input.item)
    if ((current?.revision ?? 0) !== input.expected || (current && (Number(current.valid_from) >= input.at
      || (current.valid_to !== null && Number(current.valid_to) > input.at)))) {
      throw new Error('stale-revision')
    }
    if (current && (current.classification !== input.classification || current.kind !== input.kind))
      throw new Error('classification-or-kind-change-requires-erasure')

    const ordinary = input.classification === 'ordinary'
    const embeddingText = this.#profile === vectorProfile ? canonical(quote) : quote
    const vector = ordinary && embedder ? quantize(await embedder.embed(embeddingText, 'passage')) : undefined
    const revision = input.expected + 1
    const sealed = ordinary ? undefined : this.#vault.seal(scope, input.item, revision, input)
    const event = ordinary
      ? input.source.event
      : this.#vault.fingerprint('event', [fields(scope), input.source.event]).toString('hex')
    const storedSource = ordinary ? input.source.text : null
    const directory = this.#aliasDirectory
    const changedAliases = directory?.user === scope.user && directory.character === scope.character
      ? new Set<string>()
      : undefined
    const rowId = transaction(this.#db, () => {
      const oldEvent = this.#statement('SELECT * FROM events WHERE user = ? AND character = ? AND event = ?')
        .get(...fields(scope), event)
      if (oldEvent && (oldEvent.source !== storedSource || (ordinary
        && (oldEvent.session !== input.source.session || oldEvent.turn !== input.source.turn || oldEvent.at !== input.source.at)))) {
        throw new Error('immutable-source-conflict')
      }
      if (oldEvent && ordinary) {
        const stored = this.#statement(`SELECT json_extract(payload, '$.source.roles.speaker') AS speaker,
          json_extract(payload, '$.source.roles.addressee') AS addressee
          FROM revisions WHERE user = ? AND character = ? AND event = ? LIMIT 1`).get(...fields(scope), event)
        if ((stored?.speaker ?? undefined) !== input.source.roles?.speaker
          || (stored?.addressee ?? undefined) !== input.source.roles?.addressee) {
          throw new Error('immutable-source-conflict')
        }
      }
      if (!oldEvent) {
        this.#statement('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          ...fields(scope),
          event,
          ordinary ? input.source.session : null,
          ordinary ? input.source.turn : null,
          ordinary ? input.source.at : null,
          storedSource,
        )
      }
      if (current) {
        this.#statement('UPDATE revisions SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(input.at, current.id)
        this.#statement('DELETE FROM projections WHERE revision_id = ?').run(current.id)
        this.#statement('UPDATE items SET current_revision = ? WHERE user = ? AND character = ? AND item = ?')
          .run(revision, ...fields(scope), input.item)
      }
      else {
        this.#statement('INSERT INTO items VALUES (?, ?, ?, ?, ?)').run(...fields(scope), input.item, input.classification, revision)
      }
      const rowId = Number(this.#statement(`
        INSERT INTO revisions(user, character, item, revision, event, kind, valid_from, valid_to, span_begin, span_end, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(...fields(scope), input.item, revision, event, input.kind, input.at, input.closedAt ?? null, ordinary ? input.quote[0] : null, ordinary ? input.quote[1] : null, ordinary ? JSON.stringify(input) : null).lastInsertRowid)
      if (sealed)
        this.#statement('INSERT INTO vault VALUES (?, 1, ?, ?, ?)').run(rowId, sealed.nonce, sealed.tag, sealed.ciphertext)
      else
        this.#project(rowId, input, quote, vector)
      this.#statement('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?)').run(
        ...fields(scope),
        input.operation,
        fingerprint,
        input.item,
        revision,
      )
      if (changedAliases) {
        for (const row of this.#statement('SELECT DISTINCT alias FROM aliases WHERE revision_id IN (?, ?)')
          .iterate(current ? Number(current.id) : null, rowId))
          changedAliases.add(String(row.alias))
      }
      this.#db.exec('UPDATE state SET catalog = catalog + 1')
      checkpoint?.()
      interrupt?.()
      return rowId
    })

    if (current && current.valid_to === null)
      this.#dense.close(Number(current.id), scope, input.at)
    if (vector)
      this.#dense.add([{ ...vector, id: rowId, scope, from: input.at, until: input.closedAt }])
    this.#aliasVocabulary = undefined
    const state = this.state()
    if (directory) {
      if (changedAliases) {
        for (const [key, group] of directory.groups) {
          if (group.terms.some(term => changedAliases.has(term)))
            directory.groups.delete(key)
        }
        if (input.closedAt === undefined && input.at > directory.from)
          directory.until = Math.min(directory.until, input.at)
      }
      directory.catalog = state.catalog
    }
    return { state, revision }
  }

  #formationAuthority(): Extract<FormationControl, { type: 'select' }> | undefined {
    const value = this.#statement('SELECT authority FROM formation_state').get()?.authority
    return typeof value === 'string' ? JSON.parse(value) : undefined
  }

  #formationControlPending(): boolean {
    return Boolean(this.#statement('SELECT 1 FROM formation_controls WHERE json_extract(receipt, \'$.status\') = \'deferred\' LIMIT 1').get())
  }

  #formationAuthorized(input: Pick<CommittedTurn, 'scope' | 'consentEpoch' | 'authorizationEpoch'>): boolean {
    if (this.#formationControlPending())
      return false
    const active = this.#formationAuthority()
    return Boolean(active?.enabled && active.scope.user === input.scope.user
      && active.scope.character === input.scope.character && active.scope.session === input.scope.session
      && active.consentEpoch === input.consentEpoch && active.authorizationEpoch === input.authorizationEpoch)
  }

  #formationTransaction<T>(work: () => T): T {
    const fence = this.#ledger.advanceFormationFence()
    return transaction(this.#db, () => {
      this.#statement('UPDATE formation_state SET fence = ?').run(fence)
      return work()
    })
  }

  #formationFinish(operation: string, status: FormationStatus, reason: string, item?: string, revision?: number): void {
    this.#statement(`UPDATE formation_receipts SET status = ?, reason = ?, item = ?, revision = ?, content = NULL, bytes = 0
      WHERE operation = ?`).run(status, reason, item ?? null, revision ?? null, operation)
  }

  formationStatus(operation: string): FormationReceipt {
    const active = this.#formationAuthority()
    return active ? this.formationReceipt({ scope: active.scope, operation }) : { status: 'rejected', reason: 'unknown-operation' }
  }

  formationEpochs(scope: FormationScope): { authorizationEpoch: number, consentEpoch: number, enabled: boolean, paused: boolean } {
    if (!is(formationScope, scope) || !is(scopeSchema, { user: scope.user, character: scope.character }) || scope.character === '*')
      throw new Error('invalid-scope')
    const consent = this.#statement('SELECT epoch, enabled FROM formation_consent WHERE user = ? AND character = ?').get(...fields(scope))
    return { authorizationEpoch: this.#formationAuthority()?.authorizationEpoch ?? 0, consentEpoch: Number(consent?.epoch ?? 0), enabled: consent?.enabled === 1, paused: this.#formationAuthority()?.enabled === false }
  }

  formationHealth(): FormationHealth {
    const row = this.#statement(`SELECT count(*) FILTER (WHERE status = 'queued') AS queued,
      coalesce(sum(bytes), 0) AS bytes, count(*) FILTER (WHERE status = 'committed') AS committed,
      count(*) FILTER (WHERE status = 'equivalent') AS equivalent,
      count(*) FILTER (WHERE status = 'rejected') AS rejected,
      count(*) FILTER (WHERE status = 'deferred') AS deferred,
      count(*) FILTER (WHERE status = 'stale') AS stale,
      coalesce(sum(max(0, attempts - 1)), 0) AS retries FROM formation_receipts`).get()!
    return { queued: Number(row.queued), bytes: Number(row.bytes), committed: Number(row.committed), equivalent: Number(row.equivalent), rejected: Number(row.rejected) + Number(this.#statement('SELECT rejections FROM formation_state').get()?.rejections), deferred: Number(row.deferred), stale: Number(row.stale), retries: Number(row.retries), accepting: Boolean(this.#formationAuthority()?.enabled) }
  }

  #formationExpire(): void {
    if (this.#statement('SELECT 1 FROM formation_receipts WHERE status = \'queued\' AND admitted_at <= unixepoch(\'now\', \'-7 days\') LIMIT 1').get()) {
      this.#formationTransaction(() => {
        this.#db.exec(`UPDATE formation_receipts SET status = 'stale', reason = 'source-expired', content = NULL, bytes = 0
          WHERE status = 'queued' AND admitted_at <= unixepoch('now', '-7 days')`)
      })
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }
  }

  formationAdmit(supplied: FormationAdmission): FormationReceipt {
    const parsed = safeParse(formationAdmissionSchema, supplied)
    if (!parsed.success) {
      this.#db.exec('UPDATE formation_state SET rejections = rejections + 1')
      return { status: 'rejected', reason: 'invalid-envelope' }
    }
    const { event, content } = parsed.output
    const reject = (reason: string): FormationReceipt => {
      this.#db.exec('UPDATE formation_state SET rejections = rejections + 1')
      return { operation: event.operation, status: 'rejected', reason }
    }
    if (!is(scopeSchema, { user: event.scope.user, character: event.scope.character }) || event.scope.character === '*')
      return reject('invalid-scope')
    if (event.completion !== 'committed' || event.mode !== 'durable' || event.classification !== 'ordinary')
      return reject('ineligible-event')
    if (!this.#formationAuthorized(event))
      return reject('stale-authority')
    const bytes = Buffer.byteLength(content)
    if (!bytes || bytes > formationLimits.sourceBytes || event.userMessage.revision < 1 || event.assistantMessage.revision < 1
      || event.assistantMessage.at < event.userMessage.at || event.userMessage.id === event.assistantMessage.id
      || createHash('sha256').update(content).digest('hex') !== event.userMessage.sha256) {
      return reject('invalid-source')
    }
    // Reject unsupported or sensitive content before it reaches the durable queue.
    if (!extractAssertion(content))
      return reject('unsupported-or-private')
    const fingerprint = this.#vault.fingerprint('formation-event', parsed.output).toString('hex')
    if (this.#statement('SELECT 1 FROM operations WHERE user = ? AND character = ? AND operation = ?').get(...fields(event.scope), event.operation)
      && !this.#statement('SELECT 1 FROM formation_receipts WHERE operation = ?').get(event.operation)) {
      return reject('operation-id-reused')
    }
    if (this.#statement('SELECT 1 FROM formation_controls WHERE operation = ?').get(event.operation))
      return reject('operation-id-reused')
    const alias = this.#statement('SELECT fingerprint FROM formation_admission_aliases WHERE operation = ?').get(event.operation)
    if (alias)
      return alias.fingerprint === fingerprint ? { ...this.formationStatus(event.operation), duplicate: true } : reject('operation-id-reused')
    const prior = this.#statement('SELECT fingerprint FROM formation_receipts WHERE operation = ?').get(event.operation)
    if (prior)
      return prior.fingerprint === fingerprint ? { ...this.formationStatus(event.operation), duplicate: true } : reject('operation-id-reused')
    const keys = [...fields(event.scope), event.scope.session, event.userMessage.id] as const
    if (this.#statement('SELECT 1 FROM formation_retired_sessions WHERE user = ? AND character = ? AND session = ?').get(...keys.slice(0, 3)))
      return reject('session-deleted')
    const reserved = this.#statement('SELECT revision, sha256 FROM formation_replacements WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...keys)
    if (reserved && (reserved.revision !== event.userMessage.revision || reserved.sha256 !== event.userMessage.sha256))
      return reject('replacement-mismatch')
    const source = this.#statement('SELECT revision, deleted, sha256 FROM formation_sources WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...keys)
    if (source && !source.deleted && source.revision === event.userMessage.revision && source.sha256 === event.userMessage.sha256) {
      const receipt = this.#statement('SELECT operation FROM formation_receipts WHERE user = ? AND character = ? AND session = ? AND message = ? AND source_revision = ? ORDER BY admitted_at DESC LIMIT 1').get(...keys, event.userMessage.revision)
      if (receipt) {
        this.#formationTransaction(() => this.#statement('INSERT INTO formation_admission_aliases VALUES (?, ?, ?)').run(event.operation, fingerprint, receipt.operation))
        return { ...this.formationStatus(event.operation), duplicate: true }
      }
    }
    if (source && (Number(source.revision) >= event.userMessage.revision || !source.deleted || (source.deleted === 2 && !reserved)))
      return reject('source-revision-fenced')
    this.#formationExpire()
    const health = this.#statement(`SELECT count(*) AS queued, coalesce(sum(bytes), 0) AS bytes FROM formation_receipts WHERE status = 'queued'`).get()!
    if (Number(health.queued) >= formationLimits.items || Number(health.bytes) + bytes > formationLimits.bytes)
      return reject('queue-full')
    this.#formationTransaction(() => {
      this.#statement(`INSERT INTO formation_sources(user, character, session, message, revision, deleted, sha256) VALUES (?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(user, character, session, message) DO UPDATE SET revision = excluded.revision, deleted = 0, sha256 = excluded.sha256`).run(...keys, event.userMessage.revision, event.userMessage.sha256)
      this.#statement('DELETE FROM formation_replacements WHERE user = ? AND character = ? AND session = ? AND message = ?').run(...keys)
      this.#statement(`INSERT INTO formation_receipts(operation, fingerprint, user, character, session, message, source_revision,
        source_at, consent, authorization, status, reason, event, content, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'admitted', ?, ?, ?)`)
        .run(event.operation, fingerprint, ...keys, event.userMessage.revision, event.userMessage.at, event.consentEpoch, event.authorizationEpoch, JSON.stringify(event), content, bytes)
    })
    return this.formationStatus(event.operation)
  }

  formationPause(supplied: FormationPause): FormationReceipt {
    if (this.#formationControlPending())
      return { status: 'deferred', reason: 'control-pending' }
    const parsed = safeParse(formationPauseSchema, supplied)
    if (!parsed.success)
      return { status: 'rejected', reason: 'invalid-control' }
    const { output: input } = parsed
    const active = this.#formationAuthority()
    const consent = this.#statement('SELECT enabled FROM formation_consent WHERE user = ? AND character = ?').get(...fields(input.scope))
    if (consent?.enabled !== 1 || !active || active.scope.user !== input.scope.user || active.scope.character !== input.scope.character
      || active.scope.session !== input.scope.session || active.consentEpoch !== input.consentEpoch) {
      return { status: 'rejected', reason: 'stale-authority' }
    }
    if (!active.enabled && active.authorizationEpoch === input.authorizationEpoch)
      return { status: 'committed', reason: 'authority-paused', duplicate: true }
    if (!active.enabled || input.authorizationEpoch <= active.authorizationEpoch)
      return { status: 'rejected', reason: 'stale-authority' }
    this.#formationTransaction(() => {
      this.#statement('UPDATE formation_state SET authority = ?').run(JSON.stringify({ ...active, enabled: false, authorizationEpoch: input.authorizationEpoch }))
      this.#db.exec(`UPDATE formation_receipts SET status = 'stale', reason = 'authority-paused', content = NULL, bytes = 0 WHERE status = 'queued';
        UPDATE state SET policy = policy + 1`)
    })
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return { status: 'committed', reason: 'authority-paused' }
  }

  formationControl(supplied: FormationControl): FormationReceipt {
    const parsed = safeParse(formationControlSchema, supplied)
    if (!parsed.success || !is(scopeSchema, { user: parsed.output.scope.user, character: parsed.output.scope.character }) || parsed.output.scope.character === '*')
      return { status: 'rejected', reason: 'invalid-control' }
    const { output: input } = parsed
    const scope = fields(input.scope)
    const active = this.#formationAuthority()
    if (this.#formationControlPending())
      return { status: 'deferred', reason: 'control-pending' }
    if (input.type === 'select') {
      const consent = this.#statement('SELECT epoch, enabled FROM formation_consent WHERE user = ? AND character = ?').get(...scope)
      if (active && JSON.stringify(active) === JSON.stringify(input) && consent?.enabled === Number(input.enabled))
        return { status: 'committed', reason: 'authority-selected', duplicate: true }
      if ((active && input.authorizationEpoch <= active.authorizationEpoch) || (consent && (input.consentEpoch < Number(consent.epoch)
        || (input.consentEpoch === Number(consent.epoch) && Number(input.enabled) !== consent.enabled)))) {
        return { status: 'rejected', reason: 'stale-authority' }
      }
      this.#formationTransaction(() => {
        this.#statement('UPDATE formation_state SET authority = ?').run(JSON.stringify(input))
        this.#statement(`INSERT INTO formation_consent VALUES (?, ?, ?, ?)
          ON CONFLICT(user, character) DO UPDATE SET epoch = excluded.epoch, enabled = excluded.enabled`)
          .run(...scope, input.consentEpoch, Number(input.enabled))
        this.#db.exec(`UPDATE formation_receipts SET status = 'stale', reason = 'authority-changed', content = NULL, bytes = 0 WHERE status = 'queued';
          UPDATE state SET policy = policy + 1`)
        if (!input.enabled) {
          this.#statement('DELETE FROM items WHERE user = ? AND character = ? AND item IN (SELECT item FROM formation_slots WHERE user = ? AND character = ?)').run(...scope, ...scope)
          this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'consent-withdrawn', content = NULL, bytes = 0, event = NULL WHERE user = ? AND character = ?`).run(...scope)
          this.#formationScrubRetiredSources(input.scope)
          this.#formationCleanup()
        }
      })
      if (!input.enabled) {
        this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        this.#reloadVectors()
      }
      return { status: 'committed', reason: 'authority-selected' }
    }
    if (!this.#formationAuthorized(input))
      return { status: 'rejected', reason: 'stale-authority' }
    if (input.type === 'forget') {
      const current = this.#current(input.scope, input.item)
      if (!current && this.#ledger.denies(input.scope, input.item, ''))
        return { status: 'forgotten', reason: 'forgotten', item: input.item, duplicate: true }
      if (!current || Number(current.revision) !== input.expectedRevision)
        return { status: 'rejected', reason: 'stale-revision' }
      this.#formationTransaction(() => {
        this.#statement('INSERT OR IGNORE INTO formation_forgotten_slots SELECT user, character, slot FROM formation_slots WHERE user = ? AND character = ? AND item = ?').run(...scope, input.item)
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'forget-fence', content = NULL, bytes = 0, event = NULL
          WHERE user = ? AND character = ? AND (item = ? OR status = 'queued')`).run(...scope, input.item)
        this.#formationScrubRetiredSources(input.scope)
        this.#ledger.append({ scope: { user: input.scope.user, character: input.scope.character }, item: input.item, quoteKeys: this.#forgetQuoteKeys(input.scope, input.item) })
        // Replay after this transaction so the existing suppression journal retains its crash ordering.
      })
      this.#replay(this.#db)
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      this.#reloadVectors()
      return { status: 'forgotten', reason: 'forgotten', item: input.item }
    }
    const keys = [...scope, input.scope.session, input.message] as const
    const source = this.#statement('SELECT revision, deleted FROM formation_sources WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...keys)
    if (source?.deleted && Number(source.revision) === input.revision)
      return { status: 'forgotten', reason: 'source-deleted', duplicate: true }
    if (source && Number(source.revision) > input.revision)
      return { status: 'rejected', reason: 'stale-revision' }
    this.#formationTransaction(() => {
      this.#statement(`INSERT INTO formation_sources(user, character, session, message, revision, deleted) VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT(user, character, session, message) DO UPDATE SET revision = excluded.revision, deleted = max(formation_sources.deleted, 1), sha256 = NULL`).run(...keys, input.revision)
      this.#retireManagementSources(input.scope, 'session = ? AND message = ?', keys)
      this.#statement(`UPDATE formation_receipts SET status = 'stale', reason = 'source-change-fence', content = NULL, bytes = 0
        WHERE user = ? AND character = ? AND status = 'queued'`).run(...scope)
      this.#formationScrubRetiredSources(input.scope)
      this.#formationCleanup()
    })
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.#reloadVectors()
    return { status: 'forgotten', reason: 'source-deleted' }
  }

  formationReceipt(input: FormationReceiptQuery): FormationReceipt {
    if (!is(formationReceiptQuerySchema, input) || !is(scopeSchema, { user: input.scope.user, character: input.scope.character }) || input.scope.character === '*')
      return { status: 'rejected', reason: 'invalid-scope' }
    const keys = [...fields(input.scope), input.scope.session, input.operation] as const
    const control = this.#statement('SELECT receipt FROM formation_controls WHERE user = ? AND character = ? AND session = ? AND operation = ?').get(...keys)
    if (control)
      return JSON.parse(String(control.receipt)) as FormationReceipt
    const row = this.#statement('SELECT status, reason, item, revision FROM formation_receipts WHERE user = ? AND character = ? AND session = ? AND operation = coalesce((SELECT original FROM formation_admission_aliases WHERE operation = ?), ?)').get(...keys, input.operation)
    return row ? { operation: input.operation, status: String(row.status) as FormationStatus, reason: String(row.reason), ...(row.item === null ? {} : { item: String(row.item) }), ...(row.revision === null ? {} : { revision: Number(row.revision) }) } : { operation: input.operation, status: 'rejected', reason: 'unknown-operation' }
  }

  formationReconcile(input: FormationReconcile, interrupt?: () => never): FormationReceipt {
    const reject = (reason: string): FormationReceipt => ({ status: 'rejected', reason, operation: input.operation })
    if (!is(formationReconcileSchema, input) || !is(scopeSchema, { user: input.scope.user, character: input.scope.character }) || input.scope.character === '*')
      return reject('invalid-control')
    const scope = fields(input.scope)
    const session = [...scope, input.scope.session] as const
    const fingerprint = this.#vault.fingerprint('formation-control', input).toString('hex')
    const prior = this.#statement('SELECT fingerprint, receipt FROM formation_controls WHERE operation = ?').get(input.operation)
    const priorReceipt = prior ? JSON.parse(String(prior.receipt)) as FormationReceipt : undefined
    if (prior && prior.fingerprint !== fingerprint)
      return reject('operation-id-reused')
    if (priorReceipt && priorReceipt.status !== 'deferred')
      return { ...priorReceipt, duplicate: true }
    if (this.#statement('SELECT 1 FROM formation_controls WHERE json_extract(receipt, \'$.status\') = \'deferred\' AND operation <> ? LIMIT 1').get(input.operation))
      return { status: 'deferred', reason: 'control-pending', operation: input.operation }
    if (this.#statement('SELECT 1 FROM formation_receipts WHERE operation = ? UNION ALL SELECT 1 FROM formation_admission_aliases WHERE operation = ?').get(input.operation, input.operation))
      return reject('operation-id-reused')
    const active = this.#formationAuthority()
    const consent = this.#statement('SELECT epoch, enabled FROM formation_consent WHERE user = ? AND character = ?').get(...scope)
    const floor = active?.authorizationEpoch ?? 0
    if (input.type === 'withdraw' || input.type === 'pause') {
      if (input.authorizationEpoch <= floor || (input.type === 'withdraw' ? input.consentEpoch <= Number(consent?.epoch ?? 0) : !consent || input.consentEpoch !== Number(consent.epoch) || !active?.enabled || !this.#formationAuthorized({ ...input, authorizationEpoch: floor })))
        return reject('stale-authority')
    }
    else if (input.consentEpoch > Number(consent?.epoch ?? 1) || input.authorizationEpoch > Math.max(floor, 1) || (!consent && input.type === 'forget')) {
      return reject('stale-authority')
    }
    const sources = input.type === 'delete-sources' ? input.sources : input.type === 'replace-source' ? [input] : []
    if (new Set(sources.map(source => source.message)).size !== sources.length)
      return reject('duplicate-source')
    for (const source of sources) {
      const existing = this.#statement('SELECT revision FROM formation_sources WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...session, source.message)
      const reserved = this.#statement('SELECT revision FROM formation_replacements WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...session, source.message)
      if (Number(existing?.revision ?? 0) > source.revision || Number(reserved?.revision ?? 0) > source.revision)
        return reject('stale-revision')
    }
    if (input.type === 'replace-source') {
      if (this.#statement('SELECT 1 FROM formation_retired_sessions WHERE user = ? AND character = ? AND session = ?').get(...session))
        return reject('session-deleted')
      const { replacement: target } = input
      const existing = this.#statement('SELECT revision, deleted FROM formation_sources WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...session, target.message)
      const reserved = this.#statement('SELECT revision FROM formation_replacements WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...session, target.message)
      if ((target.message === input.message && target.revision <= input.revision) || Number(existing?.revision ?? 0) >= target.revision || (target.message !== input.message && existing && !existing.deleted) || reserved)
        return reject('stale-replacement')
    }
    if (input.type === 'forget') {
      const current = this.#current(input.scope, input.item)
      const journaled = Boolean(priorReceipt && !current && this.#ledger.denies(input.scope, input.item, ''))
      if (!journaled && (!current || Number(current.revision) !== input.expectedRevision))
        return reject('stale-revision')
      if (!priorReceipt) {
        this.#formationTransaction(() => {
          this.#statement('INSERT OR IGNORE INTO formation_forgotten_slots SELECT user, character, slot FROM formation_slots WHERE user = ? AND character = ? AND item = ?').run(...scope, input.item)
          this.#statement('INSERT INTO formation_controls VALUES (?, ?, ?, ?, ?, ?)').run(input.operation, fingerprint, ...session, JSON.stringify({ operation: input.operation, status: 'deferred', reason: 'forget-pending' }))
        })
      }
      if (!journaled)
        this.#ledger.append({ scope: { user: input.scope.user, character: input.scope.character }, item: input.item, quoteKeys: this.#forgetQuoteKeys(input.scope, input.item) })
      interrupt?.()
    }
    const receipt: FormationReceipt = { operation: input.operation, status: input.type === 'pause' ? 'committed' : 'forgotten', reason: input.type }
    this.#formationTransaction(() => {
      const remove = (message?: string) => {
        const predicate = message === undefined ? 'session = ?' : 'session = ? AND message = ?'
        const keys = message === undefined ? session : [...session, message]
        this.#retireManagementSources(input.scope, predicate, keys)
      }
      for (const source of sources) {
        this.#statement(`INSERT INTO formation_sources(user, character, session, message, revision, deleted) VALUES (?, ?, ?, ?, ?, 2)
          ON CONFLICT(user, character, session, message) DO UPDATE SET revision = excluded.revision, deleted = 2, sha256 = NULL`).run(...session, source.message, source.revision)
        this.#statement('DELETE FROM formation_replacements WHERE user = ? AND character = ? AND session = ? AND message = ?').run(...session, source.message)
        remove(source.message)
      }
      if (input.type === 'replace-source') {
        const { message, revision, sha256 } = input.replacement
        this.#statement('INSERT INTO formation_replacements VALUES (?, ?, ?, ?, ?, ?)').run(...session, message, revision, sha256)
      }
      if (input.type === 'delete-session') {
        this.#statement('INSERT OR IGNORE INTO formation_retired_sessions VALUES (?, ?, ?)').run(...session)
        this.#statement('UPDATE formation_sources SET deleted = 1, sha256 = NULL WHERE user = ? AND character = ? AND session = ?').run(...session)
        this.#statement('DELETE FROM formation_replacements WHERE user = ? AND character = ? AND session = ?').run(...session)
        remove()
      }
      if (input.type === 'forget') {
        this.#statement('INSERT OR IGNORE INTO formation_forgotten_slots SELECT user, character, slot FROM formation_slots WHERE user = ? AND character = ? AND item = ?').run(...scope, input.item)
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'forget-fence', content = NULL, bytes = 0, event = NULL WHERE user = ? AND character = ? AND (item = ? OR status = 'queued')`).run(...scope, input.item)
        this.#statement('DELETE FROM items WHERE user = ? AND character = ? AND item = ?').run(...scope, input.item)
      }
      if (input.type === 'withdraw') {
        this.#statement('INSERT INTO formation_consent VALUES (?, ?, ?, 0) ON CONFLICT(user, character) DO UPDATE SET epoch = excluded.epoch, enabled = 0').run(...scope, input.consentEpoch)
        this.#statement('DELETE FROM items WHERE user = ? AND character = ? AND item IN (SELECT item FROM formation_slots WHERE user = ? AND character = ?)').run(...scope, ...scope)
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'consent-withdrawn', content = NULL, bytes = 0, event = NULL WHERE user = ? AND character = ?`).run(...scope)
        this.#statement('DELETE FROM formation_replacements WHERE user = ? AND character = ?').run(...scope)
      }
      if (input.type === 'pause' || input.type === 'withdraw') {
        const selection = active ?? { version: input.version, type: 'select', scope: input.scope, consentEpoch: input.consentEpoch }
        const sameConsentScope = selection.scope.user === input.scope.user && selection.scope.character === input.scope.character
        this.#statement('UPDATE formation_state SET authority = ?').run(JSON.stringify({
          ...selection,
          consentEpoch: sameConsentScope ? input.consentEpoch : selection.consentEpoch,
          enabled: false,
          authorizationEpoch: input.authorizationEpoch,
        }))
        this.#db.exec(`UPDATE formation_receipts SET status = 'stale', reason = 'authority-changed', content = NULL, bytes = 0 WHERE status = 'queued'; UPDATE state SET policy = policy + 1`)
      }
      if (input.type !== 'pause' && input.type !== 'withdraw') {
        this.#statement(`UPDATE formation_receipts SET status = 'stale', reason = 'source-change-fence', content = NULL, bytes = 0 WHERE user = ? AND character = ? AND status = 'queued'`).run(...scope)
      }
      this.#formationScrubRetiredSources(input.scope)
      this.#formationCleanup()
      this.#statement('INSERT INTO formation_controls VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(operation) DO UPDATE SET receipt = excluded.receipt').run(input.operation, fingerprint, ...session, JSON.stringify(receipt))
    })
    if (input.type === 'forget')
      this.#replay(this.#db)
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.#reloadVectors()
    return receipt
  }

  #formationScrubRetiredSources(scope: Scope): void {
    this.#statement(`UPDATE formation_sources SET sha256 = NULL WHERE rowid IN (
      SELECT s.rowid FROM formation_receipts f JOIN formation_sources s ON s.user = f.user AND s.character = f.character
        AND s.session = f.session AND s.message = f.message AND s.revision = f.source_revision
      WHERE f.status = 'forgotten' AND f.user = ? AND f.character = ? AND s.sha256 IS NOT NULL
    )`).run(...fields(scope))
  }

  #formationCleanup(): void {
    this.#db.exec(`DELETE FROM events WHERE NOT EXISTS (
      SELECT 1 FROM revisions r WHERE events.user = r.user AND events.character = r.character AND events.event = r.event
    ); UPDATE state SET catalog = catalog + 1`)
    this.#aliasDirectory = undefined
    this.#aliasVocabulary = undefined
  }

  async formationStep(embedder: Embedder | undefined, check: () => void, interrupt?: () => never): Promise<FormationReceipt> {
    if (this.#formationControlPending())
      return { status: 'deferred', reason: 'control-pending' }
    this.#formationExpire()
    const row = this.#statement('SELECT * FROM formation_receipts WHERE status = \'queued\' ORDER BY source_at, operation LIMIT 1').get()
    if (!row)
      return { status: 'deferred', reason: 'queue-empty' }
    const operation = String(row.operation)
    const finish = (status: FormationStatus, reason: string, item?: string, revision?: number) => {
      this.#formationTransaction(() => this.#formationFinish(operation, status, reason, item, revision))
      return this.formationStatus(operation)
    }
    if (Number(row.attempts) >= formationLimits.attempts)
      return finish('deferred', 'retry-limit')
    this.#formationTransaction(() => this.#statement('UPDATE formation_receipts SET attempts = attempts + 1 WHERE operation = ?').run(operation))
    const event = JSON.parse(String(row.event)) as CommittedTurn
    const content = String(row.content)
    if (!this.#formationAuthorized(event))
      return finish('stale', 'stale-authority')
    const source = this.#statement('SELECT revision, deleted, sha256 FROM formation_sources WHERE user = ? AND character = ? AND session = ? AND message = ?').get(...fields(event.scope), event.scope.session, event.userMessage.id)
    if (!source || source.deleted || source.revision !== event.userMessage.revision || (source.sha256 && source.sha256 !== event.userMessage.sha256))
      return finish('stale', 'source-revision-fenced')
    const assertion = extractAssertion(content)
    if (!assertion)
      return finish('rejected', 'unsupported-or-private')
    // A slot includes category, scope and qualifier. Episodes and relationships have distinct object identities.
    const multiple = assertion.kind === 'episode' || assertion.kind === 'relationship'
    const slot = this.#vault.fingerprint('formation-slot', [fields(event.scope), assertion.category, assertion.qualifier, multiple ? canonical(assertion.value) : '', assertion.kind === 'episode' ? event.userMessage.at : 0]).toString('hex')
    if (this.#statement('SELECT 1 FROM formation_forgotten_slots WHERE user = ? AND character = ? AND slot = ?').get(...fields(event.scope), slot))
      return finish('forgotten', 'suppressed')
    const value = this.#vault.fingerprint('formation-value', canonical(assertion.value)).toString('hex')
    const stored = this.#statement('SELECT item, value, latest_at FROM formation_slots WHERE user = ? AND character = ? AND slot = ?').get(...fields(event.scope), slot)
    const baseItem = `formed-${slot}`
    const retired = !stored && this.#statement('SELECT 1 FROM formation_receipts WHERE user = ? AND character = ? AND item = ? LIMIT 1').get(...fields(event.scope), baseItem)
    const item = stored ? String(stored.item) : retired && !this.#ledger.denies(event.scope, baseItem, '') ? `formed-${this.#vault.fingerprint('formation-item-generation', [slot, event.operation]).toString('hex')}` : baseItem
    const current = this.#current(event.scope, item)
    if (current && this.#statement('SELECT 1 FROM management_corrections WHERE user = ? AND character = ? AND item = ? AND revision = ?').get(...fields(event.scope), item, current.revision))
      return finish('deferred', 'user-corrected')
    if (current && Math.max(Number(current.valid_from), Number(stored?.latest_at ?? 0)) >= event.userMessage.at)
      return finish('stale', 'older-source')
    if (current?.valid_to !== null && current && !assertion.correction && event.intent !== 'correct')
      return finish('deferred', 'closed-claim')
    if (stored && stored.value === value && current?.valid_to === null && !assertion.clarification) {
      this.#formationTransaction(() => {
        this.#statement('UPDATE formation_slots SET latest_at = ? WHERE user = ? AND character = ? AND slot = ?')
          .run(event.userMessage.at, ...fields(event.scope), slot)
        this.#formationFinish(operation, 'equivalent', 'equivalent-claim', item, Number(current.revision))
      })
      return this.formationStatus(operation)
    }
    if (current && !assertion.correction && event.intent !== 'correct')
      return finish('deferred', 'conflicting-claim')
    let clarified: Row | undefined
    if (assertion.clarification) {
      const generalSlot = this.#vault.fingerprint('formation-slot', [fields(event.scope), 'preference', '', '', 0]).toString('hex')
      const general = this.#statement('SELECT item, value, latest_at FROM formation_slots WHERE user = ? AND character = ? AND slot = ?')
        .get(...fields(event.scope), generalSlot)
      clarified = general && this.#current(event.scope, String(general.item))
      if (!general || !clarified || clarified.valid_to !== null || general.value !== value
        || this.#statement('SELECT 1 FROM management_corrections WHERE user = ? AND character = ? AND item = ? AND revision = ?').get(...fields(event.scope), clarified.item, clarified.revision)
        || Number(general.latest_at) >= event.userMessage.at || current) {
        return finish('deferred', 'ambiguous-clarification')
      }
    }
    const revision = assertionRevision(event, content, assertion, item, Number(current?.revision ?? 0))
    check()
    const fence = this.#ledger.advanceFormationFence()
    try {
      await this.write({ user: event.scope.user, character: event.scope.character }, revision, embedder, undefined, interrupt, () => {
        check()
        this.#statement('UPDATE formation_state SET fence = ?').run(fence)
        this.#statement(`INSERT INTO formation_slots VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(user, character, slot) DO UPDATE SET value = excluded.value, latest_at = excluded.latest_at`).run(...fields(event.scope), slot, item, value, event.userMessage.at)
        if (clarified) {
          this.#statement('UPDATE revisions SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(event.userMessage.at, clarified.id)
          this.#statement('DELETE FROM projections WHERE revision_id = ?').run(clarified.id)
          this.#statement('UPDATE formation_receipts SET supersedes_item = ?, supersedes_revision = ? WHERE operation = ?')
            .run(clarified.item, clarified.revision, operation)
        }
        this.#formationFinish(operation, 'committed', clarified ? 'scope-clarified' : current ? 'superseded' : 'formed', item, revision.expected + 1)
      })
    }
    catch (error) {
      if (error instanceof Error && error.message === 'memory-suppressed')
        return finish('forgotten', 'suppressed')
      throw error
    }
    if (clarified) {
      this.#aliasDirectory = undefined
      this.#aliasVocabulary = undefined
      this.#reloadVectors()
    }
    return this.formationStatus(operation)
  }

  /** Rebuild one missing embedding from retained eligible evidence during idle time. */
  async historyIndexStep(scope: Scope, embedder: Embedder | undefined, check: () => void): Promise<boolean> {
    if (!is(scopeSchema, scope) || scope.character === '*' || !embedder || this.#formationControlPending())
      return false
    const formation = this.#formationAuthority()
    if (formation && (!formation.enabled || formation.scope.user !== scope.user || formation.scope.character !== scope.character))
      return false
    check()
    const row = this.#statement(`SELECT r.*, e.source FROM revisions r
      JOIN items i USING(user, character, item) JOIN events e USING(user, character, event)
      LEFT JOIN vectors v ON v.revision_id = r.id
      WHERE r.user = ? AND r.character = ?
      AND i.classification = 'ordinary' AND v.revision_id IS NULL
      ORDER BY r.valid_to IS NOT NULL, r.id LIMIT 1`).get(...fields(scope))
    if (!row)
      return false
    const record = parse(revisionSchema, JSON.parse(String(row.payload)))
    validateRevision(record)
    if (record.item !== row.item || record.source.text !== row.source || record.source.event !== row.event
      || record.classification !== 'ordinary' || record.quote[0] !== row.span_begin || record.quote[1] !== row.span_end) {
      return false
    }
    const proof = evidenceFrom(row, undefined, record)
    if (!proof || this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote)))
      return false
    const text = this.#profile === vectorProfile ? canonical(proof.quote) : proof.quote
    const catalog = this.state().catalog
    const vector = quantize(await embedder.embed(text, 'passage'))
    check()
    if (this.state().catalog !== catalog || this.#formationControlPending()
      || this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
      return false
    }
    transaction(this.#db, () => {
      this.#statement('INSERT INTO vectors VALUES (?, ?, ?, ?)').run(row.id, this.#profile, vector.value, vector.norm)
      this.#db.exec('UPDATE state SET catalog = catalog + 1')
      check()
    })
    this.#dense.add([{ ...vector, id: Number(row.id), scope, from: Number(row.valid_from), until: row.valid_to === null ? undefined : Number(row.valid_to) }])
    return true
  }

  /** This method is called only by the trusted administration path. */
  #managementRecallEnabled(scope: Scope): boolean {
    return this.#statement('SELECT enabled FROM management_recall_policy WHERE user = ? AND character = ?').get(...fields(scope))?.enabled !== 0
  }

  #managementPolicy(input: ManagementRequest): NonNullable<ManagementResult['policy']> {
    const active = this.#formationAuthority()
    const consent = this.#statement('SELECT enabled FROM formation_consent WHERE user = ? AND character = ?').get(...fields(input.scope))?.enabled === 1
    const formationEnabled = Boolean(consent && active?.enabled)
    const recallEnabled = this.#managementRecallEnabled(input.scope)
    return {
      consent,
      formationEnabled,
      recallEnabled,
      recallPermitted: consent && recallEnabled,
      authorizationEpoch: input.authorizationEpoch,
      consentEpoch: input.consentEpoch,
      policyEpoch: this.state().policy,
      retention: { stagedSourceDays: 7, catalog: 'until-forgotten', configurable: false },
    }
  }

  #managementReceipt(operation: string, scope: Scope): ManagementReceipt | undefined {
    const row = this.#statement('SELECT receipt FROM management_operations WHERE operation = ? AND user = ? AND character = ?').get(operation, ...fields(scope))
    return row ? JSON.parse(String(row.receipt)) as ManagementReceipt : undefined
  }

  #managementSave(input: ManagementMutation, fingerprint: string, receipt: ManagementReceipt, pending: string | null = null): void {
    this.#statement('INSERT INTO management_operations VALUES (?, ?, ?, ?, ?, ?)').run(input.operation, ...fields(input.scope), fingerprint, JSON.stringify(receipt), pending)
  }

  /** Resume durable forget intents before returning readiness to the host. */
  #recoverManagementForgets(interrupt?: () => never): void {
    const pending = this.#statement('SELECT operation, user, character, pending, receipt FROM management_operations WHERE pending IS NOT NULL ORDER BY operation')
    for (const row of pending.all()) {
      const denials = JSON.parse(String(row.pending)) as Denial[]
      for (const denial of denials) {
        this.#ledger.append(denial)
        interrupt?.()
      }
      this.#replay(this.#db)
      const receipt = JSON.parse(String(row.receipt)) as ManagementReceipt
      this.#formationTransaction(() => {
        const scope = { user: String(row.user), character: String(row.character) }
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'forget-fence', content = NULL, bytes = 0, event = NULL
          WHERE user = ? AND character = ? AND (status = 'queued' OR (item IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM items i WHERE i.user = formation_receipts.user AND i.character = formation_receipts.character AND i.item = formation_receipts.item)))`).run(...fields(scope))
        this.#formationScrubRetiredSources(scope)
      })
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      this.#formationTransaction(() => {
        this.#statement('UPDATE management_operations SET pending = NULL, receipt = ? WHERE operation = ?')
          .run(JSON.stringify({ ...receipt, status: 'forgotten', completed: receipt.total }), row.operation)
      })
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }
  }

  /** A retired revision can survive only when its own original evidence remains eligible. */
  #retireManagementSources(scope: Scope, predicate: string, keys: readonly string[]): void {
    const affected = this.#statement(`SELECT DISTINCT item FROM formation_receipts WHERE user = ? AND character = ? AND ${predicate} AND item IS NOT NULL`).all(...keys)
    for (const { item } of affected) {
      const current = this.#current(scope, String(item))
      if (!current)
        continue
      const manual = this.#statement('SELECT 1 FROM management_corrections WHERE user = ? AND character = ? AND item = ? AND revision = ?').get(...fields(scope), item, current.revision)
      const independent = this.#statement(`SELECT 1 FROM formation_receipts f JOIN formation_sources s
        ON s.user = f.user AND s.character = f.character AND s.session = f.session AND s.message = f.message
        WHERE f.operation = ? AND f.user = ? AND f.character = ? AND f.item = ? AND f.revision = ?
        AND f.status = 'committed' AND s.deleted = 0 AND s.revision = f.source_revision`).get(current.event, ...fields(scope), item, current.revision)
      if (!manual && !independent) {
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'source-retired', content = NULL, bytes = 0, event = NULL
          WHERE user = ? AND character = ? AND item = ?`).run(...fields(scope), item)
        this.#statement('DELETE FROM items WHERE user = ? AND character = ? AND item = ?').run(...fields(scope), item)
        continue
      }
      // Equivalent receipts do not replace the original evidence for a revision.
      const retired = this.#statement(`SELECT r.revision FROM revisions r JOIN formation_receipts f ON f.operation = r.event
        WHERE r.user = ? AND r.character = ? AND r.item = ? AND r.revision <> ?
        AND f.operation IN (SELECT operation FROM formation_receipts WHERE user = ? AND character = ? AND ${predicate})`)
        .all(...fields(scope), item, current.revision, ...keys)
      for (const row of retired) {
        this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'source-retired', content = NULL, bytes = 0, event = NULL
          WHERE user = ? AND character = ? AND item = ? AND revision = ?`).run(...fields(scope), item, row.revision)
        this.#statement('DELETE FROM revisions WHERE user = ? AND character = ? AND item = ? AND revision = ?')
          .run(...fields(scope), item, row.revision)
      }
    }
    this.#statement(`UPDATE formation_receipts SET status = 'forgotten', reason = 'source-retired', content = NULL, bytes = 0, event = NULL
      WHERE user = ? AND character = ? AND ${predicate}`).run(...keys)
  }

  /** Only the active trusted host selection can inspect or mutate its local catalog. */
  async management(input: ManagementRequest, embedder: Embedder | undefined, check: () => void, interrupt?: () => never): Promise<ManagementResult> {
    const reply = (status: ManagementResult['status'], reason?: string): ManagementResult => ({ status, reason, state: this.state() })
    const parsed = safeParse(managementRequestSchema, input)
    if (!parsed.success || !is(scopeSchema, { user: input.scope.user, character: input.scope.character }) || input.scope.character === '*')
      return reply('rejected', 'invalid-management-request')
    input = parsed.output
    const active = this.#formationAuthority()
    const consent = this.#statement('SELECT epoch FROM formation_consent WHERE user = ? AND character = ?').get(...fields(input.scope))
    if (!active || active.scope.user !== input.scope.user || active.scope.character !== input.scope.character || active.scope.session !== input.scope.session
      || active.authorizationEpoch !== input.authorizationEpoch || active.consentEpoch !== input.consentEpoch || consent?.epoch !== input.consentEpoch) {
      return reply('rejected', 'stale-authority')
    }
    if (this.#formationControlPending())
      return reply('unavailable', 'control-pending')
    check()
    const catalog = new ManagementCatalog(this.#db, this.#vault, this.#ledger, this.#managementNonce)
    if (input.type === 'detail') {
      const item = catalog.detail(input.scope, input.item, input.revision)
      return item ? { ...reply('ok'), item } : reply('unavailable', 'revision-unavailable')
    }
    if (input.type === 'list' || input.type === 'history' || input.type === 'export' || input.type === 'search') {
      let ids: number[] | undefined
      if (input.type === 'search' && input.mode === 'semantic') {
        if (!embedder)
          return reply('unavailable', 'semantic-unavailable')
        const vector = await embedder.embed(input.query, 'query')
        check()
        const history = input.view === 'current' ? undefined : { earliest: 0, closedOnly: input.view === 'historical' }
        const eligible = catalog.eligibleSemantic(input, check)
        ids = [...this.#dense.search(vector, input.scope, false, Number.MAX_SAFE_INTEGER, check, managementLimits.semanticCandidates, 0.72, history, eligible).keys()]
      }
      return catalog.page(input, this.state(), check, ids)
    }
    if (input.type === 'policy')
      return { ...reply('ok'), policy: this.#managementPolicy(input) }
    if (input.type === 'pending') {
      const rows = this.#statement('SELECT receipt FROM management_operations WHERE user = ? AND character = ? AND pending IS NOT NULL ORDER BY operation LIMIT 16').all(...fields(input.scope))
      return { ...reply('ok'), pending: rows.map(row => JSON.parse(String(row.receipt)) as ManagementReceipt) }
    }
    if (input.type === 'status') {
      const receipt = this.#managementReceipt(input.operation, input.scope)
      return receipt ? { ...reply(receipt.status), receipt } : reply('unavailable', 'unknown-operation')
    }
    if (input.type === 'restore')
      return reply('rejected', 'portable-restore-unsupported')

    // The authenticated selection can change after a restart. Operation identity stays bound to the user and character.
    const { authorizationEpoch: _authorization, consentEpoch: _consent, scope, ...payload } = input
    const fingerprint = this.#vault.fingerprint('management-operation', [fields(scope), payload]).toString('hex')
    const existing = this.#statement('SELECT fingerprint FROM management_operations WHERE operation = ?').get(input.operation)
    if (existing) {
      const receipt = this.#managementReceipt(input.operation, scope)
      if (!receipt || existing.fingerprint !== fingerprint)
        return reply('rejected', 'operation-id-reused')
      return { ...reply(receipt.status), receipt: { ...receipt, duplicate: true } }
    }
    if (input.type === 'set-recall') {
      if (input.expectedPolicy !== this.state().policy)
        return reply('stale', 'stale-policy')
      const receipt: ManagementReceipt = { operation: input.operation, status: 'committed', total: 1, completed: 1 }
      this.#formationTransaction(() => {
        this.#statement(`INSERT INTO management_recall_policy VALUES (?, ?, ?) ON CONFLICT(user, character) DO UPDATE SET enabled = excluded.enabled`).run(...fields(scope), Number(input.enabled))
        this.#db.exec('UPDATE state SET policy = policy + 1')
        this.#managementSave(input, fingerprint, receipt)
      })
      return { ...reply('committed'), receipt, policy: this.#managementPolicy(input) }
    }
    if (input.type === 'forget') {
      if (new Set(input.selection.map(item => item.item)).size !== input.selection.length)
        return reply('rejected', 'duplicate-item')
      const denials: Denial[] = []
      for (const selected of input.selection) {
        check()
        const current = this.#current(scope, selected.item)
        if (!current || current.revision !== selected.expectedRevision)
          return reply('stale', 'stale-revision')
        denials.push({ scope: { user: scope.user, character: scope.character }, item: selected.item, quoteKeys: this.#forgetQuoteKeys(scope, selected.item, check) })
      }
      check()
      const receipt: ManagementReceipt = { operation: input.operation, status: 'pending', completed: 0, total: denials.length }
      this.#formationTransaction(() => {
        this.#statement(`INSERT OR IGNORE INTO formation_forgotten_slots SELECT user, character, slot FROM formation_slots
          WHERE user = ? AND character = ? AND item IN (SELECT value FROM json_each(?))`).run(...fields(scope), JSON.stringify(denials.map(denial => denial.item)))
        this.#managementSave(input, fingerprint, receipt, JSON.stringify(denials))
      })
      // Once the receipt is durable, recovery must finish the deletion even if the caller exits.
      this.#recoverManagementForgets(interrupt)
      return { ...reply('forgotten'), receipt: this.#managementReceipt(input.operation, scope) }
    }
    const current = this.#current(scope, input.item)
    if (!current || current.revision !== input.expectedRevision || current.valid_to !== null)
      return reply('stale', 'stale-revision')
    if (current.classification !== 'ordinary' || current.kind !== 'fact' || typeof current.payload !== 'string')
      return reply('rejected', 'correction-unsupported')
    const original = parse(revisionSchema, JSON.parse(current.payload))
    const before = extractAssertion(original.source.text)
    const after = extractAssertion(input.text)
    if (!before || !after || after.kind !== 'fact' || before.category !== after.category || before.qualifier !== after.qualifier || after.clarification
      || original.claim?.subject !== scope.user) {
      return reply('rejected', 'correction-unsupported')
    }
    const slot = this.#statement('SELECT slot FROM formation_slots WHERE user = ? AND character = ? AND item = ?').get(...fields(scope), input.item)
    if (!slot)
      return reply('rejected', 'correction-unsupported')
    const at = Date.now()
    if (at <= Number(current.valid_from))
      return reply('stale', 'stale-revision')
    const event = `manual-${createHash('sha256').update(JSON.stringify([fields(scope), input.operation])).digest('hex')}`
    const revision = assertionRevision({ operation: event, scope: { ...scope, session: 'management' }, turn: input.operation, userMessage: { at } }, input.text, after, input.item, input.expectedRevision)
    if (this.#ledger.denies(scope, input.item, this.#quoteKey(scope.user, input.text)))
      return reply('rejected', 'memory-suppressed')
    const receipt: ManagementReceipt = { operation: input.operation, status: 'committed', completed: 1, total: 1, item: input.item, revision: input.expectedRevision + 1 }
    const fence = this.#ledger.advanceFormationFence()
    await this.write({ user: scope.user, character: scope.character }, revision, embedder, undefined, interrupt, () => {
      check()
      this.#statement('UPDATE formation_state SET fence = ?').run(fence)
      this.#statement('INSERT INTO management_corrections VALUES (?, ?, ?, ?, ?)').run(...fields(scope), input.item, receipt.revision!, input.operation)
      this.#statement('UPDATE formation_slots SET value = ?, latest_at = ? WHERE user = ? AND character = ? AND slot = ?')
        .run(this.#vault.fingerprint('formation-value', canonical(after.value)).toString('hex'), at, ...fields(scope), slot.slot)
      this.#managementSave(input, fingerprint, receipt)
    })
    return { ...reply('committed'), receipt, item: catalog.detail(scope, input.item, receipt.revision!) }
  }

  forget(scope: Scope, item: string): MutationResult {
    if (!is(scopeSchema, scope))
      throw new Error('invalid-scope')
    const quoteKeys = this.#forgetQuoteKeys(scope, item)
    this.#ledger.append({ scope, item, quoteKeys })
    this.#replay(this.#db)
    this.#reloadVectors()
    return { state: this.state() }
  }

  #forgetQuoteKeys(scope: Scope, item: string, check?: () => void): string[] {
    const quoteKeys = new Set<string>()
    for (const row of this.#statement(`
      SELECT r.*, e.source FROM revisions r JOIN events e USING (user, character, event)
      WHERE r.user = ? AND r.character = ? AND r.item = ?
    `).iterate(...fields(scope), item)) {
      check?.()
      const local = row.payload ? undefined : this.#openVault(this.#db, scope, row)
      const record = local ? local.source.text.slice(...local.quote) : evidenceFrom(row)?.quote
      if (record)
        quoteKeys.add(this.#quoteKey(scope.user, record))
    }
    return [...quoteKeys]
  }

  readLocal(scope: Scope, item: string): Revision | undefined {
    if (!is(scopeSchema, scope) || scope.character === '*')
      throw new Error('invalid-scope')
    const row = this.#current(scope, item)
    return row?.classification === 'sensitive' ? this.#openVault(this.#db, scope, row) : undefined
  }

  recallFailure(input: Recall): EmptyReason | undefined {
    if (!is(recallSchema, input) || !is(scopeSchema, input.authority.scope) || input.authority.scope.character === '*')
      return 'invalid-scope'
    const failure = authorityFailure(input.authority, this.state())
    if (failure)
      return failure
    if (this.#formationControlPending())
      return 'restricted'
    const formation = this.#formationAuthority()
    if (formation && (!this.formationEpochs(formation.scope).enabled || formation.scope.user !== input.authority.scope.user
      || formation.scope.character !== input.authority.scope.character || formation.scope.session !== input.authority.session)) {
      return 'restricted'
    }
    if (!this.#managementRecallEnabled(input.authority.scope))
      return 'restricted'
    if (input.authority.global && !this.#globalEnabled())
      return 'restricted'
    if (input.abstain)
      return 'intentional-abstention'
  }

  async recall(input: Recall, embedder: Embedder | undefined, check: () => void, phase: (name: string) => void): Promise<RecallResult> {
    const failure = this.recallFailure(input)
    if (failure)
      return { status: failure }
    phase('interpret')
    const words = queryTerms(input.query)
    if (!words.length)
      return { status: 'no-relevant-evidence' }
    const { scope, global } = input.authority
    const at = input.asOf ?? Math.floor(performance.timeOrigin + performance.now())
    const bindings = [...fields(scope), Number(global), at, Number(input.asOf !== undefined), at] as const
    check()

    if (input.association) {
      phase('hydrate')
      return this.#association(input, bindings, check)
    }

    if (input.claim) {
      phase('hydrate')
      const { claim: filter } = input
      const rows = this.#statement(`SELECT r.*, e.source
        ${view.replace('WHERE r.user', 'JOIN facts f ON f.revision_id = r.id WHERE r.user')}
        AND f.subject = ? AND f.predicate = ? AND (? IS NULL OR f.polarity = ?) AND (? IS NULL OR f.object = ?)
        ORDER BY r.valid_from DESC, r.id LIMIT 9`).all(
        ...bindings,
        filter.subject,
        canonical(filter.predicate),
        filter.polarity ?? null,
        filter.polarity ?? null,
        filter.object ? canonical(filter.object) : null,
        filter.object ? canonical(filter.object) : null,
      )
      const relevant = rows.flatMap((row) => {
        const evidence = evidenceFrom(row)
        if (!evidence || this.#ledger.denies(evidence.scope, evidence.item, this.#quoteKey(scope.user, evidence.quote)))
          return []
        evidence.rank = 1
        return [{ terminal: evidence }]
      })
      check()
      if (rows.length > 8 || new Set(relevant.map(item => canonical(item.terminal.claim?.object ?? item.terminal.quote))).size > 1)
        return { status: 'ambiguous' }
      return relevant.length
        ? { status: 'attachable', authority: input.authority, evidence: relevant.slice(0, 1) }
        : { status: 'no-relevant-evidence' }
    }

    phase('fts')
    const lexical = new Set<number>()
    const byAlias = new Set<number>()
    const historical = input.asOf !== undefined
    if (historical) {
      for (const row of this.#statement(`SELECT r.id, r.span_begin, r.span_end, e.source ${view} ORDER BY r.valid_from DESC, r.id LIMIT 256`).iterate(...bindings)) {
        check()
        const quote = String(row.source).slice(Number(row.span_begin), Number(row.span_end))
        if (words.some(word => containsTerm(quote, word)))
          lexical.add(Number(row.id))
      }
    }
    else {
      const match = words.map(word => `"${word}"`).join(' OR ')
      for (const row of this.#statement(`SELECT r.id ${view}
        AND r.id IN (SELECT rowid FROM search WHERE search MATCH ?)
        ORDER BY r.valid_from DESC, r.id LIMIT 48`).iterate(...bindings, match)) {
        check()
        lexical.add(Number(row.id))
      }
    }
    for (const word of words) {
      for (const row of this.#statement(`SELECT r.id ${view}
        AND r.id IN (SELECT revision_id FROM aliases WHERE alias = ?) LIMIT 32`).iterate(...bindings, word))
        byAlias.add(Number(row.id))
    }

    let dense = new Map<number, number>()
    if (embedder && this.#dense.size) {
      phase('native')
      const vector = await embedder.embed(canonical(input.query), 'query')
      phase('dense')
      check()
      dense = this.#dense.search(vector, scope, global, at, check, 24, 0.72, historical ? { earliest: at, closedOnly: false } : undefined)
    }

    phase('hydrate')
    const candidates: Candidate[] = []
    for (const id of new Set([...lexical, ...byAlias, ...dense.keys()])) {
      check()
      const row = this.#statement(`SELECT r.*, e.source ${view} AND r.id = ?`).get(...bindings, id)
      const evidence = row && evidenceFrom(row)
      if (evidence && !this.#ledger.denies(evidence.scope, evidence.item, this.#quoteKey(scope.user, evidence.quote)))
        candidates.push({ evidence, lexical: lexical.has(id), alias: byAlias.has(id), text: evidence.quote, dense: dense.get(id) ?? 0 })
    }
    const evidence = validateCandidates(input, words, candidates)
    check()
    return evidence.length
      ? { status: 'attachable', authority: input.authority, evidence }
      : { status: 'no-relevant-evidence' }
  }

  /** The exact formation slot proves supported first-person questions using their stored assertion. */
  formationRecall(input: Recall, check: () => void): RecallResult | undefined {
    if (!this.#formationAuthority() || !input.v5 || input.v5.history || input.asOf !== undefined || input.authority.global)
      return
    const { scope } = input.authority
    if (input.v5.roles?.speaker && input.v5.roles.speaker !== scope.user)
      return { status: 'restricted' }
    const question = formationQuestion(input.query)
    if (!question)
      return
    const slot = this.#vault.fingerprint('formation-slot', [fields(scope), question.category, question.qualifier, question.multiple ? canonical(question.value ?? '') : '', 0]).toString('hex')
    const selected = this.#statement('SELECT item FROM formation_slots WHERE user = ? AND character = ? AND slot = ?').get(...fields(scope), slot)
    if (!selected)
      return { status: 'no-relevant-evidence' }
    const row = this.#current(scope, String(selected.item))
    if (!row || row.valid_to !== null || Number(row.valid_from) > input.v5.now || typeof row.payload !== 'string')
      return { status: 'no-relevant-evidence' }
    const hydrated = this.#statement('SELECT r.*, e.source FROM revisions r JOIN events e USING(user, character, event) WHERE r.id = ?').get(row.id)
    if (!hydrated)
      return { status: 'stale-revision' }
    const record = parse(revisionSchema, JSON.parse(String(hydrated.payload)))
    validateRevision(record)
    const assertion = extractAssertion(record.source.text)
    const proof = evidenceFrom(hydrated, undefined, record)
    if (!assertion || !proof || record.source.roles?.speaker !== scope.user || record.claim?.subject !== scope.user || assertion.category !== question.category || assertion.qualifier !== question.qualifier
      || (question.preferenceType && !matchesPreferenceType(assertion.value, question.preferenceType))
      || (question.value && canonical(question.value) !== canonical(assertion.value)) || this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
      return { status: 'no-relevant-evidence' }
    }
    check()
    return { status: 'attachable', authority: input.authority, evidence: [{ terminal: { ...proof, rank: 1 } }] }
  }

  formationHistoricalRecall(input: Recall, questionText: string, mode: 'previous' | 'change' | 'as-of', check: () => void): RecallResult | undefined {
    const question = formationQuestion(questionText)
    if (!question || question.multiple || question.value || question.preferenceType || !input.v5 || !this.#formationAuthority() || input.authority.global)
      return
    const { scope } = input.authority
    if (input.v5.roles?.speaker && input.v5.roles.speaker !== scope.user)
      return { status: 'restricted' }
    if (mode === 'as-of' && (input.v5.history?.asOf === undefined || input.v5.history.asOf > input.v5.now))
      return { status: 'ambiguous' }
    const slot = this.#vault.fingerprint('formation-slot', [fields(scope), question.category, question.qualifier, '', 0]).toString('hex')
    const selected = this.#statement('SELECT item FROM formation_slots WHERE user = ? AND character = ? AND slot = ?').get(...fields(scope), slot)
    if (!selected)
      return { status: 'no-relevant-evidence' }
    const at = input.v5.history?.asOf ?? input.v5.now
    const temporal = mode === 'as-of'
      ? 'AND r.valid_from <= ? AND (r.valid_to IS NULL OR r.valid_to > ?)'
      : mode === 'previous'
        ? 'AND r.valid_from <= ? AND r.valid_to <= ?'
        : 'AND r.valid_from <= ? AND (r.valid_to IS NULL OR r.valid_to <= ?)'
    const rows = this.#statement(`SELECT r.*, e.source FROM revisions r JOIN events e USING(user, character, event)
      JOIN items i USING(user, character, item) WHERE r.user = ? AND r.character = ? AND r.item = ?
      AND i.classification = 'ordinary' ${temporal} ORDER BY r.valid_from, r.id LIMIT 3`).all(...fields(scope), selected.item, at, at)
    if (rows.length > (mode === 'change' ? 2 : 1))
      return { status: 'ambiguous' }
    if (mode === 'change' && (rows.length !== 2 || rows[0].valid_to !== rows[1].valid_from || rows[1].valid_to !== null))
      return { status: 'no-relevant-evidence' }
    const evidence: Proof[] = []
    for (const row of rows) {
      check()
      const record = parse(revisionSchema, JSON.parse(String(row.payload)))
      validateRevision(record)
      const assertion = extractAssertion(record.source.text)
      const proof = evidenceFrom(row, undefined, record)
      if (!proof || !assertion || record.source.roles?.speaker !== scope.user || record.claim?.subject !== scope.user
        || assertion.category !== question.category || assertion.qualifier !== question.qualifier
        || this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
        return { status: 'no-relevant-evidence' }
      }
      evidence.push({ terminal: { ...proof, rank: 1, temporal: revisionTime(row, record) } })
    }
    return evidence.length ? { status: 'attachable', authority: input.authority, evidence } : { status: 'no-relevant-evidence' }
  }

  /** Require a unique current source that explicitly names the requested topic. */
  topicRecall(input: Recall, topic: string, check: () => void): RecallResult {
    if (!input.v5 || input.v5.history || input.authority.global)
      return { status: 'no-relevant-evidence' }
    const { scope } = input.authority
    const rows = this.#statement(`SELECT r.*, e.source, a.entity FROM aliases a INDEXED BY aliases_lookup
      CROSS JOIN revisions r ON r.id = a.revision_id CROSS JOIN items i USING(user, character, item)
      CROSS JOIN events e USING(user, character, event)
      WHERE a.alias = ? AND r.user = ? AND r.character = ? AND i.classification = 'ordinary'
      AND r.valid_to IS NULL AND r.valid_from <= ? ORDER BY r.id LIMIT 9`).all(canonical(topic), ...fields(scope), input.v5.now)
    if (rows.length > 8 || new Set(rows.map(row => row.entity)).size > 1)
      return { status: 'ambiguous' }
    const proofs = new Map<string, Evidence>()
    for (const row of rows) {
      check()
      const record = parse(revisionSchema, JSON.parse(String(row.payload)))
      validateRevision(record)
      const proof = evidenceFrom(row, undefined, record)
      const entity = record.entities?.find(entity => entity.id === row.entity)
      if (proof && entity && row.entity !== scope.user && record.source.roles?.speaker === scope.user
        && entity.span[0] >= proof.span[0] && entity.span[1] <= proof.span[1]
        && containsTerm(proof.quote, topic)
        && !this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
        proofs.set(canonical(proof.quote), { ...proof, rank: 1 })
      }
    }
    const claims = this.#statement(`SELECT r.*, e.source FROM facts f INDEXED BY facts_identity
      CROSS JOIN revisions r ON r.id = f.revision_id CROSS JOIN items i USING(user, character, item)
      CROSS JOIN events e USING(user, character, event)
      WHERE f.subject = ? AND f.predicate IN ('project', 'experience', 'residence', 'relationship')
      AND f.polarity = 'positive' AND f.object = ? AND r.user = ? AND r.character = ?
      AND i.classification = 'ordinary' AND r.valid_to IS NULL AND r.valid_from <= ?
      ORDER BY r.id LIMIT 9`).all(scope.user, canonical(topic), ...fields(scope), input.v5.now)
    if (claims.length > 8)
      return { status: 'ambiguous' }
    for (const row of claims) {
      check()
      const record = parse(revisionSchema, JSON.parse(String(row.payload)))
      validateRevision(record)
      const assertion = extractAssertion(record.source.text)
      const proof = evidenceFrom(row, undefined, record)
      if (proof && assertion && record.source.roles?.speaker === scope.user && record.claim?.subject === scope.user
        && record.claim.predicate === assertion.category && canonical(assertion.value) === canonical(topic)
        && proof.span[0] === 0 && proof.span[1] === record.source.text.length
        && !this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
        proofs.set(canonical(proof.quote), { ...proof, rank: 1 })
      }
    }
    if (proofs.size > 1)
      return { status: 'ambiguous' }
    const terminal = proofs.values().next().value
    return terminal ? { status: 'attachable', authority: input.authority, evidence: [{ terminal }] } : { status: 'no-relevant-evidence' }
  }

  /** Compose a registered event from exact eligible sources in observation order. */
  registeredEpisodeRecall(input: Recall, name: string, check: () => void): RecallResult | undefined {
    if (!input.v5 || input.authority.global)
      return
    const { scope } = input.authority
    const at = input.v5.history?.asOf ?? input.v5.now
    if (at > input.v5.now)
      return { status: 'ambiguous' }
    const interval = input.v5.history ? '(r.valid_to IS NULL OR r.valid_to > ?)' : 'r.valid_to IS NULL'
    const rows = this.#statement(`SELECT r.*, e.source, ep.event_identity FROM aliases a INDEXED BY aliases_lookup
      CROSS JOIN revisions r ON r.id = a.revision_id CROSS JOIN items i USING(user, character, item)
      CROSS JOIN episodes ep ON ep.revision_id = r.id AND ep.event_identity = a.entity
      CROSS JOIN events e USING(user, character, event)
      WHERE a.alias = ? AND r.user = ? AND r.character = ? AND i.classification = 'ordinary'
      AND r.valid_from <= ? AND ${interval} ORDER BY e.at, r.id LIMIT 6`).all(canonical(name), ...fields(scope), at, ...input.v5.history ? [at] : [])
    if (!rows.length)
      return
    if (rows.length === 1)
      return { status: 'no-relevant-evidence' }
    if (rows.length > 5 || new Set(rows.map(row => row.event_identity)).size !== 1)
      return { status: 'ambiguous' }
    const evidence: Proof[] = []
    const signatures = new Set<string>()
    const outcomes = new Set<string>()
    const claims = new Map<string, string>()
    const events = new Set<string>()
    let previous = -1
    for (const row of rows) {
      check()
      const record = parse(revisionSchema, JSON.parse(String(row.payload)))
      validateRevision(record)
      const { episode } = record
      const identity = record.entities?.find(entity => entity.id === episode?.eventIdentity)
      const proof = evidenceFrom(row, undefined, record)
      if (!episode || !identity || !proof || record.source.roles?.speaker !== scope.user
        || !episode.participants.includes(scope.user) || events.has(proof.event) || record.source.at <= previous || record.source.at > at
        || record.claim?.polarity === 'negative'
        || this.#ledger.denies(scope, proof.item, this.#quoteKey(scope.user, proof.quote))) {
        return { status: 'ambiguous' }
      }
      const signature = JSON.stringify([identity.id, canonical(identity.name), episode.eventDate?.date, episode.setting, episode.activity, [...episode.participants].sort()])
      signatures.add(signature)
      if (record.claim) {
        const key = JSON.stringify([record.claim.subject, canonical(record.claim.predicate)])
        const value = JSON.stringify([record.claim.polarity, canonical(record.claim.object ?? '')])
        if (claims.has(key) && claims.get(key) !== value)
          return { status: 'ambiguous' }
        claims.set(key, value)
      }
      if (episode.outcome)
        outcomes.add(canonical(record.source.text.slice(...episode.outcome)))
      events.add(proof.event)
      previous = record.source.at
      evidence.push({ terminal: { ...proof, rank: 1, temporal: revisionTime(row, record) } })
    }
    if (signatures.size !== 1 || outcomes.size > 1)
      return { status: 'ambiguous' }
    return { status: 'attachable', authority: input.authority, evidence }
  }

  /** Intersect the existing setting and activity aliases before inline episode validation. */
  formationEpisodeLookup(input: Recall, check: () => void): FormationEpisodeLookup | undefined {
    if (!this.#formationAuthority() || !input.v5 || input.v5.history || input.asOf !== undefined || input.authority.global)
      return
    const match = /^What happened at ([\p{L}\p{M}\p{N} ._-]{1,79}) during ([\p{L}\p{M}\p{N} ._-]{1,79})\?$/iu.exec(input.query)
    if (!match)
      return
    const { scope } = input.authority
    const anchors = this.#statement(`SELECT DISTINCT a.entity FROM aliases a INDEXED BY aliases_lookup
      CROSS JOIN revisions r ON r.id = a.revision_id CROSS JOIN items i USING(user, character, item)
      WHERE a.alias = ? AND r.user = ? AND r.character = ? AND i.classification = 'ordinary' AND r.valid_to IS NULL AND r.valid_from <= ? LIMIT 2`).all(canonical(match[1]), ...fields(scope), input.v5.now)
    const aliases = anchors.map(row => ({ id: String(row.entity), form: match[1] }))
    if (aliases.length !== 1)
      return { aliases, sources: [], overflow: false }
    check()
    const rows = this.#statement(`SELECT r.*, e.source FROM aliases a INDEXED BY aliases_lookup
      CROSS JOIN revisions r ON r.id = a.revision_id CROSS JOIN items i USING(user, character, item)
      CROSS JOIN episodes ep ON ep.revision_id = r.id AND ep.setting = a.entity
      CROSS JOIN aliases activity ON activity.revision_id = r.id AND activity.entity = ep.activity
      CROSS JOIN events e ON e.user = r.user AND e.character = r.character AND e.event = r.event
      WHERE a.alias = ? AND activity.alias = ? AND r.user = ? AND r.character = ? AND i.classification = 'ordinary'
      AND r.valid_to IS NULL AND r.valid_from <= ? LIMIT 3`).all(canonical(match[1]), canonical(match[2]), ...fields(scope), input.v5.now)
    const sources = rows.flatMap((row) => {
      check()
      const record = parse(revisionSchema, JSON.parse(String(row.payload)))
      validateRevision(record)
      const evidence = evidenceFrom(row, undefined, record)
      return evidence && !this.#ledger.denies(scope, evidence.item, this.#quoteKey(scope.user, evidence.quote)) ? [{ record, evidence, validFrom: Number(row.valid_from) }] : []
    })
    return { aliases, sources, overflow: rows.length === 3 }
  }

  /** Adapt only authorized ordinary revision spans to the verified interpretation profile. */
  catalog(input: Recall, embedder: Embedder, phase: (name: string) => void): CatalogPort {
    const { scope } = input.authority
    const joined = `FROM revisions r JOIN items i USING (user, character, item)
      JOIN events e USING (user, character, event)`
    const bound = 'WHERE r.user = ? AND r.character = ? AND i.classification = \'ordinary\''
    const view = (selector: Selector) => {
      const current = selector.lane === 'active'
      const latest = selector.asOf ?? ((selector.before ?? 0) - 1)
      const earliest = selector.asOf ?? selector.after ?? 0
      const end = current ? 'r.valid_to IS NULL' : 'r.valid_to > ?'
      return {
        predicate: `${bound} AND r.valid_from <= ? AND ${end}`,
        args: current ? [...fields(scope), latest] : [...fields(scope), latest, earliest],
      }
    }
    const proofs = new Map<number, { evidence: Evidence, roles?: Source['roles'] } | undefined>()
    const approved = (row?: Row, span?: Span) => {
      if (!row)
        return
      const key = Number(row.id)
      if (!proofs.has(key)) {
        const record = typeof row.payload === 'string' ? parse(revisionSchema, JSON.parse(row.payload)) : undefined
        const evidence = record && evidenceFrom(row, undefined, record)
        const eligible = record && evidence && !this.#ledger.denies(scope, evidence.item, this.#quoteKey(scope.user, evidence.quote))
          ? { evidence, roles: record.source.roles }
          : undefined
        if (proofs.size === 256)
          proofs.delete(proofs.keys().next().value!)
        proofs.set(key, eligible)
      }
      const cached = proofs.get(key)
      if (!cached || !span)
        return cached
      const { evidence } = cached
      if (span[0] >= evidence.span[0] && span[1] <= evidence.span[1] && typeof row.source === 'string' && validSpan(row.source, span))
        return { evidence: { ...evidence, span, quote: row.source.slice(...span) }, roles: cached.roles }
    }
    const admitted = new Map<string, Source | undefined>()
    const aliasMatches = new Map<string, ReturnType<CatalogPort['aliases']>>()
    const historicalAliases = input.v5?.history !== undefined
    const aliasPoint = input.v5?.history?.asOf
    const aliasAt = aliasPoint ?? input.v5?.now ?? 0
    const aliasBindings = [...fields(scope), aliasAt, ...aliasPoint === undefined ? [] : [aliasPoint]]
    const aliasInterval = historicalAliases
      ? aliasPoint === undefined ? 'r.valid_to IS NOT NULL' : 'r.valid_to > ?'
      : 'r.valid_to IS NULL'
    const aliasProjection = `SELECT a.alias AS normalized, n.entity, n.name, n.span_begin, n.span_end,
      r.item, r.revision, min(r.id) AS witness
      FROM aliases a INDEXED BY aliases_lookup
      CROSS JOIN revisions r ON r.id = a.revision_id
      CROSS JOIN entities n ON n.revision_id = a.revision_id AND n.entity = a.entity
      CROSS JOIN items i ON i.user = r.user AND i.character = r.character AND i.item = r.item
      ${bound} AND r.valid_from <= ? AND ${aliasInterval}`
    const aliasOrder = 'GROUP BY a.alias, n.entity, n.name ORDER BY witness'
    const aliasVocabulary = () => {
      const catalog = input.authority.catalog
      if (this.#aliasVocabulary?.catalog !== catalog) {
        const entries = this.#statement('SELECT DISTINCT alias FROM aliases ORDER BY alias LIMIT 257').all().map(row => String(row.alias))
        this.#aliasVocabulary = { catalog, entries }
      }
      return this.#aliasVocabulary.entries
    }
    const aliasDirectory = () => {
      const catalog = input.authority.catalog
      if (this.#aliasDirectory && this.#aliasDirectory.user === scope.user && this.#aliasDirectory.character === scope.character
        && this.#aliasDirectory.catalog === catalog && aliasAt >= this.#aliasDirectory.from && aliasAt < this.#aliasDirectory.until) {
        return this.#aliasDirectory.groups
      }
      const future = this.#statement(`SELECT r.valid_from FROM revisions r
        WHERE r.user = ? AND r.character = ? AND r.valid_to IS NULL AND r.valid_from > ?
        ORDER BY r.valid_from LIMIT 1`).get(...aliasBindings)
      const groups = new Map<string, AliasWitnesses>()
      this.#aliasDirectory = { ...scope, catalog, from: aliasAt, until: Number(future?.valid_from ?? Infinity), groups }
      return groups
    }

    const read = (id: string, revision?: number) => this.#statement(`SELECT r.*, e.source, e.at AS observed_at, i.current_revision
      ${joined} ${bound} AND r.item = ? AND r.revision = coalesce(?, i.current_revision)`).get(...fields(scope), id, revision ?? null)

    function aliasRows(rows: Iterable<Row>, query: string): ReturnType<CatalogPort['aliases']> {
      const aliases = new Map<string, ReturnType<CatalogPort['aliases']>[number]>()
      for (const row of rows) {
        if (!query.includes(String(row.normalized)))
          continue
        const id = String(row.entity)
        let form = String(row.name)
        let start = Number(row.span_begin)
        let end = Number(row.span_end)
        if (canonical(form) !== row.normalized) {
          const witness = read(String(row.item), Number(row.revision))
          if (!witness || typeof witness.source !== 'string' || typeof witness.payload !== 'string')
            continue
          const record = parse(revisionSchema, JSON.parse(witness.payload))
          const alias = record.entities?.find(entity => entity.id === id)?.aliases.find(alias => canonical(alias) === row.normalized)
          if (!alias)
            continue
          const sourceText = witness.source
          const pattern = new RegExp(alias.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
          const match = [...sourceText.matchAll(pattern)].find(match => containsTerm(sourceText.slice(Math.max(0, match.index - 1), match.index + match[0].length + 1), alias)
            && match.index >= Number(witness.span_begin) && match.index + match[0].length <= Number(witness.span_end))
          if (!match)
            continue
          form = match[0]
          start = match.index
          end = start + form.length
        }
        const key = JSON.stringify([id, form])
        if (!aliases.has(key))
          aliases.set(key, { id, form, start, end, verified: true, source: pointer(row) })
        if (aliases.size === 65)
          break
      }
      return [...aliases.values()]
    }

    function retainAliases(query: string, matches: ReturnType<CatalogPort['aliases']>) {
      if (aliasMatches.size < 64)
        aliasMatches.set(query, matches)
      return matches
    }
    const source = (row?: Row): Source | undefined => {
      const verified = approved(row)
      if (!verified || !row || verified.evidence.span[0] !== 0 || verified.evidence.span[1] !== String(row.source).length)
        return
      const { evidence, roles } = verified
      const state = row.valid_to === null ? 'active' : row.current_revision === row.revision ? 'closed' : 'superseded'
      return { id: evidence.item, revision: evidence.revision, text: evidence.quote, roles, state, observedAt: Number(row.observed_at), validFrom: Number(row.valid_from), validTo: row.valid_to === null ? null : Number(row.valid_to) }
    }
    function pointer(row: Row): Pointer {
      return { id: String(row.item), revision: Number(row.revision) }
    }
    const parts = (text: string, minLength: number) => [...new Set((text.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu) ?? [])
      .filter(word => [...word].length >= minLength && [...word].length <= 64))].slice(0, 6)
    return {
      read: (id, rev) => {
        const key = JSON.stringify([id, rev])
        if (admitted.has(key))
          return admitted.get(key)
        const row = source(read(id, rev))
        if (admitted.size < 256)
          admitted.set(key, row)
        return row
      },
      evidence: (key, span) => approved(read(key.id, key.revision), [span.start, span.end])?.evidence,
      sourceAliases: (source) => {
        const row = read(source.id, source.revision)
        if (!row || !approved(row) || row.source !== source.text)
          return []
        const rows = this.#statement(`SELECT a.alias AS normalized, n.entity, n.name, n.span_begin, n.span_end,
          r.item, r.revision FROM aliases a JOIN entities n USING(revision_id, entity)
          JOIN revisions r ON r.id = a.revision_id WHERE r.id = ? ORDER BY a.entity, a.alias LIMIT 65`).all(row.id)
        return aliasRows(rows, canonical(source.text))
      },
      aliases: (text) => {
        const query = canonical(text)
        const previous = aliasMatches.get(query)
        if (previous)
          return previous
        const bounded = input.v5?.m3 ? boundedAliasTerms(query) : undefined
        if (bounded) {
          const rows = this.#statement(`${aliasProjection} AND a.alias IN (SELECT value FROM json_each(?)) ${aliasOrder} LIMIT 65`)
            .all(...aliasBindings, JSON.stringify(bounded))
          return retainAliases(query, aliasRows(rows, query))
        }
        const vocabulary = aliasVocabulary()
        if (vocabulary.length <= 256) {
          const terms = vocabulary.filter(alias => query.includes(alias))
          if (!terms.length)
            return retainAliases(query, [])
          const key = JSON.stringify(terms)
          if (historicalAliases) {
            const rows = this.#statement(`${aliasProjection} AND a.alias IN (SELECT value FROM json_each(?)) ${aliasOrder} LIMIT 65`)
              .all(...aliasBindings, key)
            return retainAliases(query, aliasRows(rows, query))
          }
          const directory = aliasDirectory()
          let witnesses = directory.get(key)
          if (!witnesses) {
            const rows = this.#statement(
              `${aliasProjection} AND a.alias IN (SELECT value FROM json_each(?)) ${aliasOrder} LIMIT 65`,
            ).all(...aliasBindings, key)
            witnesses = { terms, rows }
            if (directory.size === 8)
              directory.delete(directory.keys().next().value!)
            directory.set(key, witnesses)
          }
          return retainAliases(query, aliasRows(witnesses.rows, query))
        }
        const rows = this.#statement(
          `${aliasProjection} AND instr(?, a.alias) > 0 ${aliasOrder} LIMIT 65`,
        ).iterate(...aliasBindings, query)
        return retainAliases(query, aliasRows(rows, query))
      },
      prepareAliases: (sources, check) => {
        const queries = [...new Set(sources.map(source => canonical(source.text)))]
          .filter(query => !aliasMatches.has(query))
          .slice(0, 64 - aliasMatches.size)
        if (queries.length < 2 || aliasVocabulary().length <= 256)
          return
        const findAliases = this.#statement(`WITH wanted AS MATERIALIZED (
          SELECT DISTINCT alias FROM aliases INDEXED BY aliases_lookup
          WHERE EXISTS (SELECT 1 FROM json_each(?) q WHERE instr(q.value, aliases.alias) > 0)
        ) ${aliasProjection} AND a.alias IN (SELECT alias FROM wanted) ${aliasOrder}`)
        for (let offset = 0; offset < queries.length; offset += 8) {
          check()
          const batch = queries.slice(offset, offset + 8)
          const matched = batch.map(() => [] as Row[])
          for (const row of findAliases.iterate(JSON.stringify(batch), ...aliasBindings)) {
            check()
            for (const [index, query] of batch.entries()) {
              if (matched[index].length < 65 && query.includes(String(row.normalized)))
                matched[index].push(row)
            }
          }
          for (const [index, query] of batch.entries())
            retainAliases(query, aliasRows(matched[index], query))
        }
      },
      edges: (anchor, selector) => {
        const { predicate, args } = view(selector)
        return this.#statement(`SELECT r.item, r.revision FROM entities n INDEXED BY entities_identity
          CROSS JOIN revisions r ON r.id = n.revision_id CROSS JOIN items i USING(user, character, item)
          ${predicate} AND n.entity = ?
          ORDER BY r.id LIMIT 65`).all(...args, anchor).map(pointer)
      },
      terminals: (subject, selector) => {
        const { predicate, args } = view(selector)
        return this.#statement(`SELECT r.item, r.revision FROM entities n INDEXED BY entities_identity
          CROSS JOIN revisions r ON r.id = n.revision_id CROSS JOIN items i USING(user, character, item)
          ${predicate} AND n.entity = ?
          ORDER BY r.id LIMIT 8`).all(...args, subject).map(pointer)
      },
      search: async (lane, selector, antecedent, check) => {
        const { predicate, args } = view(selector)
        const current = selector.lane === 'active'
        const matches: (Source & { score: number })[] = []
        const add = (row: Row | undefined, score: number) => {
          check()
          const admittedSource = source(row)
          if (admittedSource) {
            const key = JSON.stringify([admittedSource.id, admittedSource.revision])
            if (admitted.size < 256)
              admitted.set(key, admittedSource)
            matches.push({ ...admittedSource, score })
          }
        }
        const readRevision = (id: number) => this.#statement(
          `SELECT r.*, e.source, e.at AS observed_at, i.current_revision ${joined} ${predicate} AND r.id = ?`,
        ).get(...args, id)
        if (lane === 'dense') {
          if (this.#dense.size && (selector.asOf !== undefined || selector.before !== undefined)) {
            phase('native')
            const embedded = await embedder.embed(selector.text, 'query')
            check()
            phase('dense')
            const latest = selector.asOf ?? (selector.before! - 1)
            const historical = current ? undefined : { earliest: selector.asOf ?? selector.after ?? 0, closedOnly: true }
            for (const [id, score] of this.#dense.search(embedded, scope, false, latest, check, selector.topK, -Infinity, historical))
              add(readRevision(id), score)
          }
          return matches
        }
        const words = parts(lane === 'alias' && antecedent ? `${antecedent} ${selector.text}` : selector.text, lane === 'alias' ? 3 : 1)
        if (!words.length)
          return matches
        phase(lane === 'alias' ? 'alias' : 'fts')
        if (lane === 'lexical' && current) {
          const expression = words.map(word => `"${word}"`).join(' OR ')
          const prefix = this.#statement(`SELECT rowid AS id, -bm25(search) AS score
            FROM search WHERE search MATCH ? ORDER BY score DESC, rowid LIMIT ?`).all(expression, selector.topK)
          check()
          const eligible = prefix.map(row => ({ source: readRevision(Number(row.id)), score: Number(row.score) }))
          // A fully eligible prefix already contains the exact scoped top K.
          if (eligible.every(row => row.source)) {
            for (const row of eligible)
              add(row.source, row.score)
            return matches
          }
          check()
          for (const row of this.#statement(`SELECT r.id, -bm25(search) AS score
            FROM search CROSS JOIN revisions r ON r.id = search.rowid CROSS JOIN items i USING (user, character, item)
            ${predicate} AND search MATCH ? ORDER BY score DESC, r.id LIMIT ?`).iterate(...args, expression, selector.topK))
            add(readRevision(Number(row.id)), Number(row.score))
        }
        else if (lane === 'alias') {
          const vocabulary = aliasVocabulary()
          const seen = new Set<number>()
          const aliasView = `FROM aliases a INDEXED BY aliases_lookup
            CROSS JOIN revisions r ON r.id = a.revision_id
            CROSS JOIN items i USING (user, character, item) ${predicate}`
          if (input.v5?.m3) {
            const query = canonical(antecedent ? `${antecedent} ${selector.text}` : selector.text)
            const exact = [...new Set([...aliasMatches.values()].flatMap(aliases => aliases.map(alias => canonical(alias.form))))]
              .filter(alias => query.includes(alias))
            if (!exact.length)
              return matches
            for (const row of this.#statement(`SELECT a.revision_id ${aliasView} AND a.alias IN (SELECT value FROM json_each(?))
              GROUP BY a.revision_id ORDER BY a.revision_id LIMIT ?`).iterate(...args, JSON.stringify(exact), selector.topK)) {
              add(readRevision(Number(row.revision_id)), 1)
            }
            return matches
          }
          for (const word of words) {
            check()
            const term = canonical(word)
            const matching = vocabulary.length <= 256 ? vocabulary.filter(alias => alias.includes(term)) : undefined
            if (matching?.length === 0)
              continue
            const rows = matching?.length === 1
              ? this.#statement(`SELECT a.revision_id ${aliasView} AND a.alias = ?
                GROUP BY a.revision_id ORDER BY a.revision_id LIMIT ?`).iterate(...args, matching[0], selector.topK)
              : this.#statement(`SELECT a.revision_id ${aliasView} AND a.alias IN (
                SELECT DISTINCT alias FROM aliases INDEXED BY aliases_lookup WHERE instr(alias, ?) > 0
              ) GROUP BY a.revision_id ORDER BY a.revision_id LIMIT ?`).iterate(...args, term, selector.topK)
            for (const row of rows) {
              const id = Number(row.revision_id)
              if (!seen.has(id)) {
                seen.add(id)
                add(readRevision(id), 1)
              }
              if (matches.length === selector.topK)
                return matches
            }
          }
        }
        else {
          for (const row of this.#statement(`SELECT r.*, e.source, e.at AS observed_at, i.current_revision ${joined} ${predicate}
            ORDER BY r.id LIMIT 256`).iterate(...args)) {
            check()
            if (typeof row.source === 'string' && words.some(word => containsTerm(row.source as string, word)))
              add(row, 1)
            if (matches.length === selector.topK)
              break
          }
        }
        return matches
      },
    }
  }

  /** Exercise watchdog recovery while SQLite executes a read-only synthetic statement. */
  runSqliteCancellationProbe(): void {
    this.#statement(`WITH RECURSIVE steps(n) AS (
      VALUES(1) UNION ALL SELECT n + 1 FROM steps WHERE n < 40000000
    ) SELECT sum(n) FROM steps`).get()
  }

  audit(rebuild?: true): Audit {
    if (rebuild)
      this.#db.exec('INSERT INTO search(search) VALUES(\'rebuild\')')
    this.#db.exec('INSERT INTO search(search, rank) VALUES(\'integrity-check\', 1)')
    const count = (table: 'items' | 'projections' | 'vectors') => Number(this.#statement(`SELECT count(*) AS n FROM ${table}`).get()?.n)
    const projectionErrors = Number(this.#statement(`
      SELECT count(*) AS n FROM revisions r JOIN items i USING(user, character, item)
      LEFT JOIN projections p ON p.revision_id = r.id
      WHERE (p.revision_id IS NOT NULL) <> (r.valid_to IS NULL AND i.classification = 'ordinary')
    `).get()?.n)
    return {
      integrity: String(this.#statement('PRAGMA quick_check').get()?.quick_check),
      foreignKeyErrors: this.#statement('PRAGMA foreign_key_check').all().length,
      items: count('items'),
      projections: count('projections'),
      vectors: count('vectors'),
      projectionErrors,
      deletions: this.#ledger.epoch,
      schema: Number(this.#statement('PRAGMA user_version').get()?.user_version),
    }
  }

  backup(name: string): MutationResult {
    this.#statement('VACUUM INTO ?').run(this.#backupPath(name))
    return { state: this.state() }
  }

  restore(name: string): MutationResult {
    const previous = this.state()
    const global = this.#globalEnabled()
    const staged = join(this.#directory, `restore-${randomUUID()}.sqlite`)
    const source = new SQLite(this.#backupPath(name), { readOnly: true })
    try {
      if (this.#ledger.formationFence > 0) {
        const exists = source.prepare('SELECT 1 FROM sqlite_schema WHERE name = \'formation_state\'').get()
        if (!exists || Number(source.prepare('SELECT fence FROM formation_state').get()?.fence) !== this.#ledger.formationFence)
          throw new Error('stale-formation-backup')
      }
      source.prepare('VACUUM INTO ?').run(staged)
    }
    finally {
      source.close()
    }
    const db = connect(staged)
    try {
      migrate(db)
      if (Number(db.prepare('SELECT fence FROM formation_state').get()?.fence) < this.#ledger.formationFence)
        throw new Error('stale-formation-backup')
      this.#initialize(db)
      db.prepare(`UPDATE state SET catalog = max(catalog, ?) + 1, policy = max(policy, ?) + 1,
        route_epoch = max(route_epoch, ?) + 1, global_enabled = ?`).run(previous.catalog, previous.policy, previous.routeEpoch, Number(global))
      if (db.prepare('PRAGMA foreign_key_check').get() || db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('backup-integrity-check-failed')
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }
    finally {
      db.close()
    }
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.#db.close()
    const path = join(this.#directory, 'memory.sqlite')
    try {
      renameSync(staged, path)
    }
    finally {
      this.#db = connect(path)
      this.#statements.clear()
      this.#aliasDirectory = undefined
      this.#aliasVocabulary = undefined
      this.#reloadVectors()
    }
    return { state: this.state() }
  }

  close(): void {
    this.#db.close()
    this.#ledger.close()
    this.#vault.close()
    this.#owner.close()
  }

  #statement(sql: string): StatementSync {
    const cached = this.#statements.get(sql)
    if (cached)
      return cached
    const statement = this.#db.prepare(sql)
    this.#statements.set(sql, statement)
    return statement
  }

  #backupPath(name: string): string {
    if (!/^backup-[\w-]{1,64}$/u.test(name))
      throw new Error('invalid-backup-name')
    return join(this.#directory, `${name}.sqlite`)
  }

  #project(id: number, input: Revision, quote: string, vector?: Vector): void {
    if (input.closedAt === undefined)
      this.#statement('INSERT INTO projections VALUES (?, ?)').run(id, canonical(quote))
    if (vector)
      this.#statement('INSERT INTO vectors VALUES (?, ?, ?, ?)').run(id, this.#profile, vector.value, vector.norm)
    if (input.claim)
      this.#statement('INSERT INTO facts VALUES (?, ?, ?, ?, ?)').run(id, input.claim.subject, canonical(input.claim.predicate), input.claim.polarity, input.claim.object ? canonical(input.claim.object) : null)
    const { episode } = input
    if (episode) {
      this.#statement('INSERT INTO episodes VALUES (?, ?, ?, ?, ?, ?)').run(
        id,
        episode.setting ?? null,
        episode.activity ?? null,
        JSON.stringify(episode.participants),
        episode.outcome ? JSON.stringify(episode.outcome) : null,
        episode.eventIdentity ?? null,
      )
      const step = this.#statement('INSERT INTO episode_events VALUES (?, ?, ?, ?)')
      episode.sequence.forEach(([start, end], index) => step.run(id, index, start, end))
    }
    if (input.intention)
      this.#statement('INSERT INTO intentions VALUES (?, ?, ?, ?)').run(id, input.intention.due, input.intention.expires, input.intention.state)
    for (const entity of input.entities ?? []) {
      this.#statement('INSERT INTO entities VALUES (?, ?, ?, ?, ?)').run(id, entity.id, entity.name, ...entity.span)
      const alias = this.#statement('INSERT INTO aliases VALUES (?, ?, ?)')
      for (const term of new Set([entity.name, ...entity.aliases].map(canonical)))
        alias.run(id, entity.id, term)
    }
    for (const relation of input.relations ?? [])
      this.#statement('INSERT INTO relations VALUES (?, ?, ?, ?, ?, ?)').run(id, relation.from, relation.to, relation.predicate, ...relation.span)
  }

  #current(scope: Scope, item: string): Row | undefined {
    return this.#statement(`SELECT r.*, i.classification FROM revisions r JOIN items i USING (user, character, item)
      WHERE r.user = ? AND r.character = ? AND r.item = ? AND r.revision = i.current_revision`).get(...fields(scope), item)
  }

  #openVault(db: DatabaseSync, scope: Scope, row: Row): Revision | undefined {
    const sealed = db.prepare('SELECT nonce, tag, ciphertext, key_version FROM vault WHERE revision_id = ?').get(row.id)
    if (!sealed || sealed.key_version !== 1)
      return
    return parse(revisionSchema, this.#vault.open(scope, String(row.item), Number(row.revision), {
      nonce: sealed.nonce as Uint8Array,
      tag: sealed.tag as Uint8Array,
      ciphertext: sealed.ciphertext as Uint8Array,
    }))
  }

  #quoteKey(user: string, quote: string): string {
    return this.#vault.fingerprint('quote', [user, canonical(quote)]).toString('hex')
  }

  #initialize(db: DatabaseSync): void {
    migrate(db)
    const previous = 'e5-small-int8/4d24e2bc/compact-unigram/06d49a51/tok128/i8-cosine-v1'
    const retired = this.#profile === vectorProfile ? previous : `${previous}/original-text`
    if (db.prepare('SELECT 1 FROM vectors WHERE profile NOT IN (?, ?) LIMIT 1').get(this.#profile, retired))
      throw new Error('vector-profile-mismatch')
    if (db.prepare(`SELECT 1 FROM vectors v JOIN revisions r ON r.id = v.revision_id
      JOIN items i USING(user, character, item) WHERE i.classification <> 'ordinary' LIMIT 1`).get()) {
      throw new Error('ineligible-vector-revision')
    }
    db.prepare('INSERT OR IGNORE INTO vector_profile VALUES (?, 384)').run(this.#profile)
    this.#replay(db)
    // Drop only derived data after replaying deletions. The idle worker rebuilds current revisions first.
    transaction(db, () => {
      if (db.prepare('DELETE FROM vectors WHERE profile = ?').run(retired).changes)
        db.exec('UPDATE state SET catalog = catalog + 1')
    })
  }

  #replay(db: DatabaseSync): void {
    const current = Number(db.prepare('SELECT deletion FROM state').get()?.deletion)
    if (current > this.#ledger.epoch)
      throw new Error('suppression-watermark-regressed')
    if (current === this.#ledger.epoch)
      return
    const groups = new Map<string, { scope: Scope, items: Set<string> }>()
    const include = (scope: Scope, item: string) => {
      const key = JSON.stringify(fields(scope))
      let group = groups.get(key)
      if (!group) {
        group = { scope, items: new Set() }
        groups.set(key, group)
      }
      group.items.add(item)
    }
    for (const entry of this.#ledger.entries.slice(current))
      include(entry.scope, entry.item)
    const removed: { id: number, scope: Scope }[] = []
    transaction(db, () => {
      for (const row of db.prepare(`
        SELECT r.id, r.user, r.character, r.item, r.revision, r.span_begin, r.span_end, e.source, i.classification
        FROM revisions r JOIN events e USING(user, character, event)
        JOIN items i USING(user, character, item)
      `).iterate()) {
        const scope = { user: String(row.user), character: String(row.character) }
        const item = String(row.item)
        if (this.#ledger.denies(scope, item, '')) {
          include(scope, item)
          continue
        }
        // The immutable SQL span was validated at write time. Only the exact quote is needed for suppression replay.
        const local = row.classification === 'sensitive' ? this.#openVault(db, scope, row) : undefined
        const span: Span = [Number(row.span_begin), Number(row.span_end)]
        const quote = local ? local.source.text.slice(...local.quote) : typeof row.source === 'string' && validSpan(row.source, span) ? row.source.slice(...span) : undefined
        if (!quote)
          throw new Error('invalid-source-provenance')
        if (this.#ledger.denies(scope, item, this.#quoteKey(scope.user, quote)))
          include(scope, item)
      }
      const selection = 'user = ? AND character = ? AND item IN (SELECT value FROM json_each(?))'
      const erase = db.prepare(`DELETE FROM items WHERE ${selection}`)
      const fence = db.prepare(`INSERT OR IGNORE INTO formation_forgotten_slots SELECT user, character, slot FROM formation_slots WHERE ${selection}`)
      const scrub = db.prepare(`UPDATE formation_sources SET sha256 = NULL WHERE rowid IN (
        SELECT s.rowid FROM formation_receipts f JOIN formation_sources s ON s.user = f.user AND s.character = f.character
        AND s.session = f.session AND s.message = f.message AND s.revision = f.source_revision
        WHERE f.user = ? AND f.character = ? AND f.item IN (SELECT value FROM json_each(?)))`)
      const retire = db.prepare(`UPDATE formation_receipts SET status = 'forgotten', reason = 'forget-fence', content = NULL, bytes = 0, event = NULL WHERE ${selection}`)
      const revisions = db.prepare(`SELECT id FROM revisions WHERE ${selection}`)
      for (const { scope, items } of groups.values()) {
        const keys = [...fields(scope), JSON.stringify([...items])] as const
        if (db === this.#db) {
          for (const row of revisions.iterate(...keys))
            removed.push({ id: Number(row.id), scope })
        }
        fence.run(...keys)
        scrub.run(...keys)
        retire.run(...keys)
        erase.run(...keys)
      }
      db.exec(`DELETE FROM events WHERE NOT EXISTS (
        SELECT 1 FROM revisions r WHERE events.user = r.user AND events.character = r.character AND events.event = r.event
      )`)
      db.prepare('UPDATE state SET deletion = ?, catalog = catalog + 1').run(this.#ledger.epoch)
      this.#aliasDirectory = undefined
      this.#aliasVocabulary = undefined
    })
    for (const { id, scope } of removed)
      this.#dense.delete(id, scope)
  }

  #globalEnabled(): boolean {
    return this.#statement('SELECT global_enabled FROM state').get()?.global_enabled === 1
  }

  #reloadVectors(): void {
    this.#dense = new DenseIndex()
    for (const row of this.#statement(`
      SELECT r.id, r.user, r.character, r.valid_from, r.valid_to, v.value, v.norm
      FROM vectors v JOIN revisions r ON v.revision_id = r.id WHERE v.profile = ?
    `).iterate(this.#profile)) {
      this.#dense.add([{ id: Number(row.id), scope: { user: String(row.user), character: String(row.character) }, from: Number(row.valid_from), until: row.valid_to === null ? undefined : Number(row.valid_to), value: row.value as Uint8Array, norm: Number(row.norm) }])
    }
  }

  #association(input: Recall, bindings: readonly [string, string, number, number, number, number], check: () => void): RecallResult {
    const { anchor, via, terminal } = input.association!
    const edges = this.#statement(`SELECT r.*, e.source, l.source AS subject, l.span_begin AS edge_begin, l.span_end AS edge_end
      ${view.replace('WHERE r.user', 'JOIN relations l ON l.revision_id = r.id WHERE r.user')}
      AND l.predicate = ? AND EXISTS (
        SELECT 1 FROM aliases a WHERE a.revision_id = r.id AND a.entity = l.target AND a.alias = ?
      ) LIMIT 9`).all(...bindings, via, canonical(anchor))
    check()
    const subjects = new Set(edges.map(row => row.subject))
    if (edges.length > 8 || subjects.size > 1)
      return { status: 'ambiguous' }
    const edge = edges[0]
    if (!edge)
      return { status: 'no-relevant-evidence' }
    const connection = evidenceFrom(edge, [Number(edge.edge_begin), Number(edge.edge_end)])
    if (!connection)
      return { status: 'stale-revision' }
    const rows = this.#statement(`SELECT r.*, e.source, f.polarity
      ${view.replace('WHERE r.user', 'JOIN facts f ON f.revision_id = r.id WHERE r.user')}
      AND f.subject = ? AND f.predicate = ? AND r.character = ? LIMIT 9`).all(...bindings, edge.subject, canonical(terminal), edge.character)
    const evidence: Proof[] = []
    const unique = new Set<string>()
    for (const row of rows) {
      check()
      const item = evidenceFrom(row)
      if (item) {
        item.rank = 1
        unique.add(canonical(item.quote))
        evidence.push({ terminal: item, connection })
      }
    }
    if (unique.size > 1)
      return { status: 'ambiguous' }
    return evidence.length
      ? { status: 'attachable', authority: input.authority, evidence: evidence.slice(0, 1) }
      : { status: 'no-relevant-evidence' }
  }
}

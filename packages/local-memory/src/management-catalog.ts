import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'

import type { Scope, State } from './contracts'
import type { ManagementItem, ManagementPageRequest, ManagementResult, ManagementSource } from './management-contract'
import type { SuppressionLedger } from './suppression'
import type { Vault } from './vault'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { parse } from 'valibot'

import { revisionSchema } from './contracts'
import { canonical, validateRevision, validSpan } from './evidence'
import { committedTurnSchema } from './formation-contract'
import { extractAssertion } from './formation-extraction'
import { managementLimits } from './management-contract'

type Row = Record<string, SQLOutputValue>
const from = `FROM revisions r JOIN items i USING(user, character, item)
  JOIN events e USING(user, character, event)
  LEFT JOIN formation_receipts f ON f.operation = r.event AND f.user = r.user AND f.character = r.character AND f.item = r.item AND f.revision = r.revision
  LEFT JOIN formation_sources s ON s.user = f.user AND s.character = f.character AND s.session = f.session AND s.message = f.message
  LEFT JOIN management_corrections m ON m.user = r.user AND m.character = r.character AND m.item = r.item AND m.revision = r.revision`
const select = `SELECT r.*, i.classification, i.current_revision, e.source, e.at AS observed_at,
  e.session AS event_session, e.turn AS event_turn,
  f.session AS source_session, f.message AS source_message, f.source_revision, f.status AS source_status, f.event AS formation_event,
  s.deleted AS source_deleted, s.revision AS live_source_revision, s.sha256 AS source_sha256, m.operation AS manual_operation ${from}`
const scoped = 'r.user = ? AND r.character = ?'

/** Read projections in the existing SQLite owner. Cursors authenticate a single catalog epoch and selection. */
export class ManagementCatalog {
  #db: DatabaseSync
  #vault: Vault
  #ledger: SuppressionLedger
  #nonce: string

  constructor(db: DatabaseSync, vault: Vault, ledger: SuppressionLedger, nonce: string) {
    this.#db = db
    this.#vault = vault
    this.#ledger = ledger
    this.#nonce = nonce
  }

  #project(row: Row, scope: Scope, detail: boolean): ManagementItem | undefined {
    const item: ManagementItem = {
      item: String(row.item),
      revision: Number(row.revision),
      currentRevision: Number(row.current_revision),
      kind: row.kind as ManagementItem['kind'],
      classification: row.classification as ManagementItem['classification'],
      value: null,
      observedAt: null,
      validFrom: Number(row.valid_from),
      validTo: row.valid_to === null ? null : Number(row.valid_to),
      current: row.valid_to === null,
      source: { type: 'restricted', status: 'restricted' },
    }
    if (this.#ledger.denies(scope, item.item, ''))
      return
    if (item.classification === 'sensitive')
      return item
    if (typeof row.source !== 'string' || typeof row.payload !== 'string')
      return
    const record = parse(revisionSchema, JSON.parse(row.payload))
    validateRevision(record)
    if (!validSpan(row.source, record.quote) || record.source.text !== row.source || record.source.event !== row.event
      || record.source.session !== row.event_session || record.source.turn !== row.event_turn || record.source.at !== row.observed_at
      || record.quote[0] !== row.span_begin || record.quote[1] !== row.span_end) {
      return
    }
    const quote = row.source.slice(...record.quote)
    const key = this.#vault.fingerprint('quote', [scope.user, canonical(quote)]).toString('hex')
    if (this.#ledger.denies(scope, item.item, key))
      return
    let source: ManagementSource
    if (row.manual_operation !== null) {
      source = { type: 'manual', status: 'available', event: String(row.event) }
    }
    else if (row.source_message !== null) {
      if (row.source_deleted !== 0 || row.live_source_revision !== row.source_revision || row.source_status !== 'committed' || typeof row.formation_event !== 'string')
        return
      const committed = parse(committedTurnSchema, JSON.parse(row.formation_event))
      const digest = createHash('sha256').update(row.source).digest('hex')
      if (committed.operation !== record.source.event || committed.scope.user !== scope.user || committed.scope.character !== scope.character
        || committed.scope.session !== row.source_session || committed.scope.session !== record.source.session || committed.turn !== record.source.turn
        || committed.userMessage.id !== row.source_message || committed.userMessage.revision !== row.source_revision
        || committed.userMessage.at !== record.source.at || committed.userMessage.sha256 !== digest
        || (row.source_sha256 !== null && row.source_sha256 !== digest)) {
        return
      }
      source = { type: 'conversation', status: 'available', event: String(row.event), session: String(row.source_session), message: String(row.source_message), sourceRevision: Number(row.source_revision), turn: record.source.turn }
    }
    else {
      source = { type: 'record', status: 'available', event: String(row.event) }
    }
    source.span = record.quote
    if (detail)
      source.quote = quote
    const assertion = extractAssertion(record.source.text)
    return { ...item, observedAt: record.source.at, value: detail ? quote : quote.slice(0, 512), source, canCorrect: Boolean(item.current && item.kind === 'fact' && assertion && source.type !== 'record'), qualifier: assertion?.qualifier || undefined, claim: record.claim, eventDate: record.episode?.eventDate?.date, intention: record.intention }
  }

  detail(scope: Scope, item: string, revision: number): ManagementItem | undefined {
    const row = this.#db.prepare(`${select} WHERE ${scoped} AND r.item = ? AND r.revision = ?`).get(scope.user, scope.character, item, revision)
    return row && this.#project(row, scope, true)
  }

  /** Filter the dense lane before ranking. Only revision identities enter this bounded owner-side set. */
  eligibleSemantic(input: Extract<ManagementPageRequest, { type: 'search' }>, check: () => void): Set<number> | undefined {
    const filters = input.filters
    if (filters?.classification === 'sensitive')
      return new Set()
    if (!filters || (!filters.kind && !filters.session && filters.observedFrom === undefined && filters.observedTo === undefined))
      return
    const predicates = [scoped, 'i.classification = \'ordinary\'']
    const bindings: SQLInputValue[] = [input.scope.user, input.scope.character]
    if (filters.kind) {
      predicates.push('r.kind = ?')
      bindings.push(filters.kind)
    }
    if (filters.session) {
      predicates.push('f.session = ?')
      bindings.push(filters.session)
    }
    if (filters.observedFrom !== undefined) {
      predicates.push('e.at >= ?')
      bindings.push(filters.observedFrom)
    }
    if (filters.observedTo !== undefined) {
      predicates.push('e.at <= ?')
      bindings.push(filters.observedTo)
    }
    const ids = new Set<number>()
    for (const row of this.#db.prepare(`SELECT r.id ${from} WHERE ${predicates.join(' AND ')}`).iterate(...bindings)) {
      check()
      ids.add(Number(row.id))
    }
    return ids
  }

  page(input: ManagementPageRequest, state: State, check: () => void, denseIds?: number[]): ManagementResult {
    const { cursor, ...request } = input
    const binding = createHash('sha256').update(JSON.stringify([this.#nonce, state, request])).digest('hex')
    let anchor: { at: number, id: number } | undefined
    if (cursor) {
      const [payload, signature, extra] = cursor.split('.')
      if (!payload || !signature || extra || this.#vault.fingerprint('management-cursor', payload).toString('hex') !== signature)
        return { status: 'rejected', reason: 'invalid-cursor', state }
      try {
        const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
        if (decoded.binding !== binding)
          return { status: 'stale', reason: 'cursor-invalidated', state }
        if (!Number.isSafeInteger(decoded.at) || !Number.isSafeInteger(decoded.id))
          return { status: 'rejected', reason: 'invalid-cursor', state }
        anchor = { at: decoded.at, id: decoded.id }
      }
      catch {
        return { status: 'rejected', reason: 'invalid-cursor', state }
      }
    }
    const predicates = [scoped]
    const bindings: SQLInputValue[] = [input.scope.user, input.scope.character]
    const add = (predicate: string, ...values: SQLInputValue[]) => {
      predicates.push(predicate)
      bindings.push(...values)
    }
    if (input.type === 'history') {
      add('r.item = ?', input.item)
    }
    else {
      const filters = input.filters
      if (input.view !== 'all')
        add(input.view === 'current' ? 'r.valid_to IS NULL' : 'r.valid_to IS NOT NULL')
      if (filters?.kind)
        add('r.kind = ?', filters.kind)
      if (filters?.classification)
        add('i.classification = ?', filters.classification)
      if (filters?.observedFrom !== undefined && filters?.observedTo !== undefined && filters.observedFrom > filters.observedTo)
        return { status: 'rejected', reason: 'invalid-date-range', state }
      if (filters?.observedFrom !== undefined)
        add('e.at >= ?', filters.observedFrom)
      if (filters?.observedTo !== undefined)
        add('e.at <= ?', filters.observedTo)
      if (filters?.session)
        add('f.session = ?', filters.session)
      if (input.type === 'export')
        add('i.classification = \'ordinary\'')
      if (input.type === 'search') {
        add('i.classification = \'ordinary\'')
        if (input.mode === 'semantic') {
          if (!denseIds?.length)
            return { status: 'ok', state, items: [] }
          add(`r.id IN (${denseIds.map(() => '?').join(',')})`, ...denseIds)
        }
        else {
          const words = canonical(input.query).match(/[\p{L}\p{M}\p{N}]+/gu)?.slice(0, 14)
          if (!words?.length)
            return { status: 'rejected', reason: 'invalid-query', state }
          const match = words.map(word => `"${word}"`).join(' AND ')
          const alias = canonical(input.query)
          const candidates = 'SELECT rowid FROM search WHERE search MATCH ? UNION SELECT revision_id FROM aliases WHERE alias = ?'
          if (input.view === 'current') {
            add(`r.id IN (${candidates})`, match, alias)
          }
          else {
            const historical = `SELECT h.id FROM revisions h JOIN events he USING(user, character, event)
              WHERE h.user = ? AND h.character = ? AND h.valid_to IS NOT NULL
              AND ${words.map(() => 'instr(management_quote(he.source, h.span_begin, h.span_end), ?) > 0').join(' AND ')}`
            add(`r.id IN (${candidates} UNION ${historical})`, match, alias, input.scope.user, input.scope.character, ...words)
          }
        }
      }
    }
    const direction = input.sort === 'newest' ? 'DESC' : 'ASC'
    if (anchor) {
      const comparison = direction === 'DESC' ? '<' : '>'
      if (input.type === 'history')
        add(`r.revision ${comparison} ?`, anchor.id)
      else
        add(`(r.valid_from, r.id) ${comparison} (?, ?)`, anchor.at, anchor.id)
    }
    // Retired sources can never contribute an eligible projected row.
    add('(f.operation IS NULL OR (f.status = \'committed\' AND s.deleted = 0 AND s.revision = f.source_revision))')
    const order = input.type === 'history' ? `r.revision ${direction}` : `r.valid_from ${direction}, r.id ${direction}`
    const rows = this.#db.prepare(`${select} WHERE ${predicates.join(' AND ')}
      ORDER BY ${order} LIMIT ?`).all(...bindings, input.pageSize + 1)
    const items: ManagementItem[] = []
    for (const row of rows.slice(0, input.pageSize)) {
      check()
      const item = this.#project(row, input.scope, input.type === 'export')
      if (item)
        items.push(item)
    }
    const result: ManagementResult = { status: 'ok', state, items }
    if (rows.length > input.pageSize) {
      const last = rows[input.pageSize - 1]
      const payload = Buffer.from(JSON.stringify({ binding, at: Number(last.valid_from), id: Number(input.type === 'history' ? last.revision : last.id) })).toString('base64url')
      result.nextCursor = `${payload}.${this.#vault.fingerprint('management-cursor', payload).toString('hex')}`
    }
    if (input.type === 'export')
      result.exportVersion = 'memory-catalog/1'
    if (denseIds?.length === managementLimits.semanticCandidates)
      result.truncated = true
    return result
  }
}

import type { DualPathReadEvidenceResponse } from '../../../../shared/eventa/dual-path'

import { Buffer } from 'node:buffer'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { redactText } from '@proj-airi/computer-use-mcp'

export const EVIDENCE_ENTRY_MAX_BYTES = 16 * 1024
export const EVIDENCE_VAULT_MAX_ENTRIES = 100
export const DEFAULT_EVIDENCE_READ_MAX_CHARS = 4096

const TRUNCATION_SUFFIX = '\n...[TRUNCATED]'

interface StoredEvidenceRecord {
  evidenceId: string
  tool: string
  argsSummary: string
  resultText: string
  outcome: string
  reasonCode: string
  redactedCount: number
  truncated: boolean
  recordedAt: string
}

export interface AppendEvidenceParams {
  tool: string
  argsSummary?: string
  resultText: string
  outcome: string
  reasonCode: string
}

function truncateUtf8Bytes(input: string, maxBytes: number): { value: string, truncated: boolean } {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes)
    return { value: input, truncated: false }

  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  const buf = Buffer.from(input, 'utf8')
  let end = Math.min(budget, buf.length)
  // Avoid splitting a multi-byte UTF-8 character sequence.
  while (end > 0 && (buf[end] & 0xC0) === 0x80)
    end -= 1

  return {
    value: `${buf.subarray(0, end).toString('utf8')}${TRUNCATION_SUFFIX}`,
    truncated: true,
  }
}

function parseEvidenceNumber(id: string): number {
  const match = /^ev-(\d+)$/.exec(id)
  return match ? Number.parseInt(match[1], 10) : 0
}

/**
 * Durable per-session redacted raw tool output store.
 * Stored separately from the sidecar journal at `<storeRoot>/sessions/<hash>.evidence.jsonl`.
 */
export class EvidenceVault {
  readonly filePath: string
  private readonly entries: StoredEvidenceRecord[] = []
  private readonly byId = new Map<string, StoredEvidenceRecord>()
  private nextId = 1

  constructor(storeRoot: string, sessionHash: string) {
    this.filePath = join(storeRoot, 'sessions', `${sessionHash}.evidence.jsonl`)
    this.loadFromDisk()
  }

  private loadFromDisk() {
    if (!existsSync(this.filePath))
      return

    let content = ''
    try {
      content = readFileSync(this.filePath, 'utf8')
    }
    catch {
      return
    }

    let maxSeen = 0
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed)
        continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<StoredEvidenceRecord>
        if (typeof parsed.evidenceId !== 'string' || typeof parsed.tool !== 'string' || typeof parsed.resultText !== 'string')
          continue
        const entry: StoredEvidenceRecord = {
          evidenceId: parsed.evidenceId,
          tool: parsed.tool,
          argsSummary: typeof parsed.argsSummary === 'string' ? redactText(parsed.argsSummary).value : '',
          resultText: redactText(parsed.resultText).value,
          outcome: typeof parsed.outcome === 'string' ? parsed.outcome : 'unknown',
          reasonCode: typeof parsed.reasonCode === 'string' ? redactText(parsed.reasonCode).value : 'unknown',
          redactedCount: typeof parsed.redactedCount === 'number' ? parsed.redactedCount : 0,
          truncated: Boolean(parsed.truncated),
          recordedAt: typeof parsed.recordedAt === 'string' ? parsed.recordedAt : new Date(0).toISOString(),
        }
        this.entries.push(entry)
        this.byId.set(entry.evidenceId, entry)
        maxSeen = Math.max(maxSeen, parseEvidenceNumber(entry.evidenceId))
      }
      catch {
        // Ignore corrupt JSONL lines during replay.
      }
    }

    this.nextId = maxSeen + 1
    while (this.entries.length > EVIDENCE_VAULT_MAX_ENTRIES) {
      const evicted = this.entries.shift()
      if (evicted)
        this.byId.delete(evicted.evidenceId)
    }
  }

  private rewriteDisk() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const body = this.entries.map(item => JSON.stringify(item)).join('\n')
    writeFileSync(this.filePath, body ? `${body}\n` : '', 'utf8')
  }

  append(params: AppendEvidenceParams): string {
    const evidenceId = `ev-${this.nextId++}`
    const redactedArgs = redactText(params.argsSummary ?? '')
    const redactedResult = redactText(params.resultText)
    const redactedReason = redactText(params.reasonCode)
    const capped = truncateUtf8Bytes(redactedResult.value, EVIDENCE_ENTRY_MAX_BYTES)
    const entry: StoredEvidenceRecord = {
      evidenceId,
      tool: params.tool,
      argsSummary: truncateUtf8Bytes(redactedArgs.value, 1024).value,
      resultText: capped.value,
      outcome: params.outcome,
      reasonCode: redactedReason.value,
      redactedCount: redactedArgs.redactedCount + redactedResult.redactedCount + redactedReason.redactedCount,
      truncated: capped.truncated,
      recordedAt: new Date().toISOString(),
    }

    this.entries.push(entry)
    this.byId.set(entry.evidenceId, entry)

    if (this.entries.length > EVIDENCE_VAULT_MAX_ENTRIES) {
      while (this.entries.length > EVIDENCE_VAULT_MAX_ENTRIES) {
        const evicted = this.entries.shift()
        if (evicted)
          this.byId.delete(evicted.evidenceId)
      }
      this.rewriteDisk()
    }
    else {
      mkdirSync(dirname(this.filePath), { recursive: true })
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8')
    }

    return evidenceId
  }

  read(evidenceId: string, offset = 0, maxChars = DEFAULT_EVIDENCE_READ_MAX_CHARS): DualPathReadEvidenceResponse {
    const entry = this.byId.get(evidenceId)
    if (!entry) {
      return {
        ok: false,
        error: 'evidence_not_found',
      }
    }

    const totalChars = entry.resultText.length
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.min(Math.floor(offset), totalChars)) : 0
    const safeMaxChars = Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : DEFAULT_EVIDENCE_READ_MAX_CHARS
    const slice = entry.resultText.slice(safeOffset, safeOffset + safeMaxChars)
    const truncated = entry.truncated || (safeOffset + slice.length < totalChars)

    return {
      ok: true,
      entry: {
        evidenceId: entry.evidenceId,
        tool: entry.tool,
        redactedContent: slice,
        totalChars,
        truncated,
        recordedAt: entry.recordedAt,
      },
    }
  }

  size(): number {
    return this.entries.length
  }
}

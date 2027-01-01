import type {
  DualPathIngestProjectSlicePayload,
  DualPathIngestProjectSliceResponse,
  DualPathProjectActivatePayload,
  DualPathProjectActivateResponse,
  DualPathProjectCouplingNote,
  DualPathProjectShardDetail,
  DualPathProjectShardIndexEntry,
} from '../../../../shared/eventa/dual-path'

import process from 'node:process'

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { redactText } from '@proj-airi/computer-use-mcp'

export interface ProjectShardArchiveSection {
  id: string
  header: string
  content: string
}

export interface ProjectShard {
  id: string
  name: string
  whenToUse: string
  role: string
  triggers: string[]
  coupledWith: string[]
  couplingNotes: DualPathProjectCouplingNote[]
  intentRevision: number
  updatedAt: string
  evidenceIds: string[]
  coreLines: string[]
  archiveSections: ProjectShardArchiveSection[]
}

export interface ProjectShardManagerOptions {
  rootDir: string
  maxCoreChars?: number
  maxArchiveSectionChars?: number
  maxEvidenceIds?: number
  maxCouplingNotes?: number
  idleConsolidateMs?: number
  consolidator?: (prompt: string, signal: AbortSignal) => Promise<string | undefined>
  now?: () => Date
  onEvent?: (event: string, detail?: Record<string, unknown>) => void
}

const DEFAULT_MAX_CORE_CHARS = 1600
const DEFAULT_MAX_ARCHIVE_SECTION_CHARS = 2400
const DEFAULT_MAX_EVIDENCE_IDS = 24
const DEFAULT_MAX_COUPLING_NOTES = 6
const DEFAULT_IDLE_CONSOLIDATE_MS = 8000
const DEFAULT_MAX_INDEX_PROJECTS = 8
const MAX_LINE_CHARS = 240
const MAX_TRIGGERS = 16
const MAX_WHEN_TO_USE_CHARS = 120
const MAX_ROLE_CHARS = 140
const MAX_CONTRACT_CHARS = 160

const TRIVIAL_NOISE_RE = /^(?:hi|hello|hey|yo|ok|okay|yes|no|thanks|thx|good\s*(?:morning|afternoon|evening|night)|good night)\b[!?.~\s]*$/i
const CORRECTION_RE = /\b(?:instead|actually|switch to|changed to|change to|replaced? with|rather than|no longer use|rework|revise|deprecated|superseded|redo)\b/i
const COUPLING_HINT_RE = /\b(?:coupled|coupling|shared|share|shares|depends on|dependency|dependencies|interface|contract|field|port|schema|api|endpoint|config)\b/i
const EXPLICIT_PROJECT_EN_RE = /\bproject\s+([\w-]{1,24})\b/gi
const PATH_SEG_RE = /(?:[a-z]:[\\/]|[\\/])(?:[\w.-]+[\\/])*([\w.-]{2,32})[\\/]/gi
const BACKTICK_ID_RE = /`([a-z][\w.-]{2,36})`/gi

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'from',
  'into',
  'true',
  'false',
  'null',
  'undefined',
  'json',
  'text',
  'file',
  'files',
  'tool',
  'status',
  'executed',
  'error',
  'output',
  'result',
  'users',
  'user',
  'src',
  'apps',
  'packages',
  'services',
  'main',
  'renderer',
  'store',
  'stores',
  'index',
  'test',
  'tests',
  'temp',
  'tmp',
  'roaming',
  'appdata',
  'windows',
  'program',
  'terminal_exec',
  'computer_observe',
  'computer_act',
  'computer_verify',
  'dual_path_read_evidence',
  'dual_path_library_lookup',
  'dual_path_project_activate',
  'dual_path_delegate',
  'evidenceid',
  'exitcode',
])

const GENERIC_PROJECT_STOP_TOKENS = new Set([
  'a',
  'an',
  'this',
  'that',
  'new project',
  'old project',
  'and',
  'the',
  'project',
])

function truncate(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars)
    return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === '\'' && last === '\''))
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function quoteYamlString(value: string): string {
  const cleaned = value.replace(/\r?\n/g, ' ').trim()
  return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function parseInlineArray(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']'))
    return []
  const inner = trimmed.slice(1, -1).trim()
  if (!inner)
    return []
  const items: string[] = []
  let current = ''
  let quote: '"' | '\'' | undefined
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[i + 1]
        i += 1
        continue
      }
      if (ch === quote)
        quote = undefined
      else
        current += ch
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === ',') {
      const value = current.trim()
      if (value)
        items.push(value)
      current = ''
      continue
    }
    current += ch
  }
  const tail = current.trim()
  if (tail)
    items.push(tail)
  return items
}

function parseFrontmatter(content: string): { meta: Record<string, string | number | string[]>, body: string } {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n'))
    return { meta: {}, body: normalized }
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx < 0)
    return { meta: {}, body: normalized }
  const header = normalized.slice(4, endIdx)
  const body = normalized.slice(endIdx + 5)
  const meta: Record<string, string | number | string[]> = {}
  for (const line of header.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0)
      continue
    const key = trimmed.slice(0, colonIdx).trim()
    const rawVal = trimmed.slice(colonIdx + 1).trim()
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = parseInlineArray(rawVal)
    }
    else if (/^-?\d+$/.test(rawVal)) {
      meta[key] = Number.parseInt(rawVal, 10)
    }
    else {
      meta[key] = unquoteScalar(rawVal)
    }
  }
  return { meta, body }
}

function parseCouplingNotes(raw: string[] | undefined): DualPathProjectCouplingNote[] {
  if (!Array.isArray(raw))
    return []
  const out: DualPathProjectCouplingNote[] = []
  for (const item of raw) {
    const sepIdx = item.indexOf('::')
    if (sepIdx <= 0)
      continue
    const targetId = item.slice(0, sepIdx).trim()
    const contract = item.slice(sepIdx + 2).trim()
    if (targetId && contract)
      out.push({ targetId, contract })
  }
  return out
}

function parseShardBody(body: string): { coreLines: string[], archiveSections: ProjectShardArchiveSection[] } {
  const normalized = body.replace(/\r\n/g, '\n')
  const archiveMarkerIdx = normalized.search(/^##\s+Archive\s*$/m)
  const corePart = archiveMarkerIdx >= 0 ? normalized.slice(0, archiveMarkerIdx) : normalized
  const archivePart = archiveMarkerIdx >= 0 ? normalized.slice(archiveMarkerIdx) : ''

  const coreLines = corePart
    .replace(/^##\s+Core Summary\s*$/m, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('- '))
    .map(line => line.slice(2).trim())
    .filter(Boolean)

  const archiveSections: ProjectShardArchiveSection[] = []
  if (archivePart) {
    let currentId = ''
    let currentHeader = ''
    let currentLines: string[] = []
    const flushSection = () => {
      const content = currentLines.join('\n').trim()
      if (currentId && content)
        archiveSections.push({ id: currentId, header: currentHeader, content })
      currentId = ''
      currentHeader = ''
      currentLines = []
    }
    for (const line of archivePart.split('\n')) {
      if (line.startsWith('### ')) {
        const headerText = line.slice(4).trim()
        const firstToken = headerText.split(/\s+/)[0] ?? ''
        if (/^archive-\d+$/.test(firstToken)) {
          flushSection()
          currentId = firstToken
          currentHeader = headerText
          continue
        }
      }
      if (currentId)
        currentLines.push(line)
    }
    flushSection()
  }

  return { coreLines, archiveSections }
}

function parseShardMarkdown(raw: string, fallbackId: string): ProjectShard | undefined {
  const { meta, body } = parseFrontmatter(raw)
  const id = (typeof meta.id === 'string' && meta.id.trim()) ? meta.id.trim() : fallbackId
  const name = (typeof meta.name === 'string' && meta.name.trim()) ? meta.name.trim() : id
  const whenToUse = typeof meta.whenToUse === 'string' ? meta.whenToUse.trim() : `Activate when working on ${name}`
  const role = typeof meta.role === 'string' ? meta.role.trim() : `Track key facts, decisions, and pending work for ${name}`
  const triggers = Array.isArray(meta.triggers) ? meta.triggers.map(t => t.trim()).filter(Boolean) : [name.toLowerCase()]
  const coupledWith = Array.isArray(meta.coupledWith) ? meta.coupledWith.map(t => t.trim()).filter(Boolean) : []
  const couplingNotes = parseCouplingNotes(Array.isArray(meta.couplingNotes) ? meta.couplingNotes : undefined)
  const intentRevision = typeof meta.intentRevision === 'number' && Number.isFinite(meta.intentRevision) ? meta.intentRevision : 1
  const updatedAt = typeof meta.updatedAt === 'string' && meta.updatedAt.trim() ? meta.updatedAt.trim() : new Date(0).toISOString()
  const evidenceIds = Array.isArray(meta.evidenceIds) ? meta.evidenceIds.map(t => t.trim()).filter(Boolean) : []
  const { coreLines, archiveSections } = parseShardBody(body)

  return {
    id,
    name,
    whenToUse,
    role,
    triggers,
    coupledWith,
    couplingNotes,
    intentRevision,
    updatedAt,
    evidenceIds,
    coreLines,
    archiveSections,
  }
}

function serializeShardMarkdown(shard: ProjectShard): string {
  const fmLines = [
    '---',
    `id: ${quoteYamlString(shard.id)}`,
    `name: ${quoteYamlString(shard.name)}`,
    `whenToUse: ${quoteYamlString(truncate(shard.whenToUse, MAX_WHEN_TO_USE_CHARS))}`,
    `role: ${quoteYamlString(truncate(shard.role, MAX_ROLE_CHARS))}`,
    `triggers: [${shard.triggers.map(quoteYamlString).join(', ')}]`,
    `coupledWith: [${shard.coupledWith.map(quoteYamlString).join(', ')}]`,
    `couplingNotes: [${shard.couplingNotes.map(note => quoteYamlString(`${note.targetId}::${truncate(note.contract, MAX_CONTRACT_CHARS)}`)).join(', ')}]`,
    `intentRevision: ${shard.intentRevision}`,
    `updatedAt: ${quoteYamlString(shard.updatedAt)}`,
    `evidenceIds: [${shard.evidenceIds.map(quoteYamlString).join(', ')}]`,
    '---',
    '',
    '## Core Summary',
  ]

  const coreBlock = shard.coreLines.length > 0
    ? shard.coreLines.map(line => `- ${line}`).join('\n')
    : '- (no core entries yet)'

  const archiveParts = ['## Archive']
  for (const section of shard.archiveSections) {
    archiveParts.push(`### ${section.header}\n${section.content}`)
  }

  return `${fmLines.join('\n')}\n${coreBlock}\n\n${archiveParts.join('\n\n')}\n`
}

function slugifyProjectId(rawLabel: string): string {
  const cleaned = rawLabel.trim().toLowerCase()
  const ascii = cleaned
    .replace(/[^a-z0-9\u4E00-\u9FA5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  if (ascii && /[a-z0-9]/.test(ascii)) {
    const safeAscii = ascii.replace(/[\u4E00-\u9FA5]+/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
    if (safeAscii)
      return safeAscii.startsWith('proj-') ? safeAscii : `proj-${safeAscii}`
  }
  // Deterministic short hash for pure CJK labels so filenames stay ASCII-safe across platforms.
  let h = 0x811C9DC5
  for (let i = 0; i < cleaned.length; i++) {
    h ^= cleaned.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `proj-${(h >>> 0).toString(16).padStart(8, '0')}`
}

function normalizeToken(token: string): string {
  return token.trim().toLowerCase()
}

function extractCandidateLabels(text: string): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw)
      return
    const trimmed = raw.trim().replace(/^['"`]+|['"`.,;:!?]+$/g, '')
    if (trimmed.length < 1 || trimmed.length > 36)
      return
    const lower = trimmed.toLowerCase()
    if (STOP_WORDS.has(lower) || GENERIC_PROJECT_STOP_TOKENS.has(lower))
      return
    if (seen.has(lower))
      return
    seen.add(lower)
    candidates.push(trimmed)
  }

  for (const match of text.matchAll(EXPLICIT_PROJECT_EN_RE)) {
    const label = match[1]?.trim()
    if (label && !STOP_WORDS.has(label.toLowerCase()))
      add(`project ${label}`)
  }
  for (const match of text.matchAll(PATH_SEG_RE)) {
    const seg = match[1]?.trim()
    if (seg && seg.length >= 3 && !STOP_WORDS.has(seg.toLowerCase()))
      add(seg)
  }
  for (const match of text.matchAll(BACKTICK_ID_RE)) {
    const ident = match[1]?.trim()
    if (ident && !STOP_WORDS.has(ident.toLowerCase()))
      add(ident)
  }
  return candidates
}

function extractKeywords(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^\w\u4E00-\u9FA5-]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t))
  const out = new Set(tokens)
  for (const token of tokens) {
    const cjkRuns = token.match(/[\u4E00-\u9FA5]{2,}/g)
    if (!cjkRuns)
      continue
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i += 1)
        out.add(run.slice(i, i + 2))
    }
  }
  return [...out]
}

function redactSliceText(text: string): string {
  return redactText(text).value.trim()
}

function cleanBulletLine(role: 'user' | 'assistant' | 'tool', text: string, toolName?: string, evidenceId?: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const prefix = role === 'tool'
    ? `[tool:${toolName ?? 'unknown'}${evidenceId ? ` ${evidenceId}` : ''}]`
    : role === 'user'
      ? '[user]'
      : '[assistant]'
  return truncate(`${prefix} ${flat}`, MAX_LINE_CHARS)
}

function keywordOverlap(a: string, b: string): number {
  const kwA = new Set(extractKeywords(a))
  const kwB = new Set(extractKeywords(b))
  if (kwA.size === 0 || kwB.size === 0)
    return 0
  let hits = 0
  for (const token of kwA) {
    if (kwB.has(token))
      hits += 1
  }
  return hits / Math.min(kwA.size, kwB.size)
}

function toIndexEntry(shard: ProjectShard): DualPathProjectShardIndexEntry {
  return {
    id: shard.id,
    name: shard.name,
    whenToUse: shard.whenToUse,
    role: shard.role,
    coupledWith: [...shard.coupledWith],
    couplingNotes: shard.couplingNotes.map(note => ({ ...note })),
    intentRevision: shard.intentRevision,
    updatedAt: shard.updatedAt,
    archiveSections: shard.archiveSections.map(section => section.id),
  }
}

function toDetail(shard: ProjectShard, archiveSection?: ProjectShardArchiveSection): DualPathProjectShardDetail {
  const coreSummary = shard.coreLines.length > 0
    ? shard.coreLines.map(line => `- ${line}`).join('\n')
    : '- (no core entries yet)'
  return {
    ...toIndexEntry(shard),
    coreSummary,
    evidenceIds: [...shard.evidenceIds],
    ...(archiveSection ? { archiveSection: archiveSection.id, archiveContent: archiveSection.content } : {}),
  }
}

/**
 * Project-sharded hierarchical context memory with Skill-style progressive activation.
 *
 * - Stores one Markdown dossier per project/topic under `<rootDir>/<id>.md`.
 * - Separates a tiny always-injected Skill index (`formatSkillIndexPrompt`) from the capped
 *   `## Core Summary` body (~600-800 tokens) and deep `## Archive` sections.
 * - Uses symmetric `coupledWith` edges + 1-line `couplingNotes` contracts instead of copying
 *   shared details across dossiers.
 * - Guarantees zero foreground GPU contention: deterministic ingestion runs synchronously on
 *   CPU with zero VRAM, and optional LLM consolidation only fires after idle debounce and
 *   aborts immediately when `notifyForegroundBusy()` is called.
 */
export class ProjectShardManager {
  private readonly rootDir: string
  private readonly maxCoreChars: number
  private readonly maxArchiveSectionChars: number
  private readonly maxEvidenceIds: number
  private readonly maxCouplingNotes: number
  private readonly idleConsolidateMs: number
  private readonly consolidator?: (prompt: string, signal: AbortSignal) => Promise<string | undefined>
  private readonly now: () => Date
  private readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void

  private readonly shards = new Map<string, ProjectShard>()
  private readonly dirtyIds = new Set<string>()
  private readonly pendingDeltas = new Map<string, string[]>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private activeConsolidation: { controller: AbortController, projectId: string, expectedRevision: number } | undefined
  private loaded = false

  constructor(options: ProjectShardManagerOptions) {
    this.rootDir = options.rootDir
    this.maxCoreChars = options.maxCoreChars ?? DEFAULT_MAX_CORE_CHARS
    this.maxArchiveSectionChars = options.maxArchiveSectionChars ?? DEFAULT_MAX_ARCHIVE_SECTION_CHARS
    this.maxEvidenceIds = options.maxEvidenceIds ?? DEFAULT_MAX_EVIDENCE_IDS
    this.maxCouplingNotes = options.maxCouplingNotes ?? DEFAULT_MAX_COUPLING_NOTES
    this.idleConsolidateMs = options.idleConsolidateMs ?? DEFAULT_IDLE_CONSOLIDATE_MS
    this.consolidator = options.consolidator
    this.now = options.now ?? (() => new Date())
    this.onEvent = options.onEvent
  }

  private emit(event: string, detail?: Record<string, unknown>): void {
    this.onEvent?.(event, detail)
  }

  private ensureLoaded(): void {
    if (this.loaded)
      return
    this.loaded = true
    if (!existsSync(this.rootDir))
      return
    try {
      const files = readdirSync(this.rootDir)
        .filter(name => name.endsWith('.md'))
        .sort()
      for (const fileName of files) {
        const filePath = join(this.rootDir, fileName)
        const raw = readFileSync(filePath, 'utf8')
        const fallbackId = fileName.slice(0, -3)
        const parsed = parseShardMarkdown(raw, fallbackId)
        if (parsed)
          this.shards.set(parsed.id, parsed)
      }
    }
    catch (error) {
      this.emit('load_error', { error: String(error) })
    }
  }

  private persistShard(shard: ProjectShard): void {
    mkdirSync(this.rootDir, { recursive: true })
    const targetPath = join(this.rootDir, `${shard.id}.md`)
    const tmpPath = `${targetPath}.${process.pid}.tmp`
    const content = serializeShardMarkdown(shard)
    writeFileSync(tmpPath, content, 'utf8')
    try {
      renameSync(tmpPath, targetPath)
    }
    catch {
      writeFileSync(targetPath, content, 'utf8')
    }
  }

  listProjects(): DualPathProjectShardIndexEntry[] {
    this.ensureLoaded()
    return [...this.shards.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toIndexEntry)
  }

  getCount(): number {
    this.ensureLoaded()
    return this.shards.size
  }

  /**
   * Immediately aborts any in-flight background LLM consolidation and pushes the idle timer
   * back so foreground local inference never competes for the GPU.
   */
  notifyForegroundBusy(): void {
    if (this.activeConsolidation) {
      const active = this.activeConsolidation
      this.activeConsolidation = undefined
      active.controller.abort(new Error('Foreground chat became active'))
      this.emit('consolidation_aborted', { projectId: active.projectId, reason: 'foreground_busy' })
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    if (this.dirtyIds.size > 0 && this.consolidator)
      this.scheduleIdleConsolidation()
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    if (this.activeConsolidation) {
      this.activeConsolidation.controller.abort(new Error('ProjectShardManager disposed'))
      this.activeConsolidation = undefined
    }
  }

  private scoreShardMatch(shard: ProjectShard, text: string): number {
    const lower = text.toLowerCase()
    let score = 0
    if (lower.includes(shard.id.toLowerCase()))
      score += 10
    if (shard.name && lower.includes(shard.name.toLowerCase()))
      score += 8
    for (const trigger of shard.triggers) {
      if (trigger.length >= 2 && lower.includes(trigger.toLowerCase()))
        score += 3
    }
    const keywords = extractKeywords(text)
    if (keywords.length > 0) {
      const hay = `${shard.id} ${shard.name} ${shard.role} ${shard.whenToUse} ${shard.triggers.join(' ')}`.toLowerCase()
      for (const kw of keywords) {
        if (hay.includes(kw))
          score += 1
      }
    }
    return score
  }

  private getOrCreateShard(id: string, name: string, triggers: string[], nowIso: string): ProjectShard {
    const existing = this.shards.get(id)
    if (existing) {
      for (const trigger of triggers) {
        const norm = normalizeToken(trigger)
        if (norm.length >= 2 && !existing.triggers.includes(norm) && existing.triggers.length < MAX_TRIGGERS)
          existing.triggers.push(norm)
      }
      return existing
    }
    const created: ProjectShard = {
      id,
      name: truncate(name, 48),
      whenToUse: truncate(`Activate when ${name}-related requirements, files, or historical decisions come up`, MAX_WHEN_TO_USE_CHARS),
      role: truncate(`Keep ${name}'s core facts, settled decisions, and open to-dos`, MAX_ROLE_CHARS),
      triggers: [...new Set([name, id, ...triggers].map(normalizeToken).filter(t => t.length >= 2))].slice(0, MAX_TRIGGERS),
      coupledWith: [],
      couplingNotes: [],
      intentRevision: 1,
      updatedAt: nowIso,
      evidenceIds: [],
      coreLines: [],
      archiveSections: [],
    }
    this.shards.set(id, created)
    return created
  }

  private addCouplingEdge(a: ProjectShard, b: ProjectShard, contract: string, nowIso: string): number {
    if (a.id === b.id)
      return 0
    let added = 0
    const cleanContract = truncate(contract, MAX_CONTRACT_CHARS)
    const linkOne = (src: ProjectShard, dst: ProjectShard) => {
      let edgeAdded = false
      if (!src.coupledWith.includes(dst.id)) {
        src.coupledWith.push(dst.id)
        edgeAdded = true
      }
      const existingNote = src.couplingNotes.find(note => note.targetId === dst.id)
      if (existingNote) {
        if (cleanContract && existingNote.contract !== cleanContract)
          existingNote.contract = cleanContract
      }
      else {
        src.couplingNotes.push({ targetId: dst.id, contract: cleanContract })
        if (src.couplingNotes.length > this.maxCouplingNotes)
          src.couplingNotes.shift()
        edgeAdded = true
      }
      if (edgeAdded)
        added += 1
      src.updatedAt = nowIso
    }
    linkOne(a, b)
    linkOne(b, a)
    return added
  }

  private rolloverCoreOverflow(shard: ProjectShard, nowIso: string): void {
    const coreText = () => shard.coreLines.map(line => `- ${line}`).join('\n')
    const overflow: string[] = []
    while (shard.coreLines.length > 2 && coreText().length > this.maxCoreChars) {
      const oldest = shard.coreLines.shift()
      if (oldest)
        overflow.push(oldest)
    }
    if (overflow.length === 0)
      return
    const nextIdx = shard.archiveSections.length + 1
    const id = `archive-${nextIdx}`
    const header = `${id} (${nowIso.slice(0, 10)}, rev ${shard.intentRevision})`
    const rawContent = overflow.map(line => `- ${line}`).join('\n')
    shard.archiveSections.push({
      id,
      header,
      content: rawContent.slice(0, this.maxArchiveSectionChars),
    })
  }

  private routeTargets(
    text: string,
    payload: DualPathIngestProjectSlicePayload,
    nowIso: string,
  ): { primary?: ProjectShard, secondaries: ProjectShard[] } {
    if (payload.explicitProjectId?.trim()) {
      const explicitId = slugifyProjectId(payload.explicitProjectId)
      const explicitName = payload.explicitProjectName?.trim() || payload.explicitProjectId.trim()
      const triggers = extractCandidateLabels(text)
      const primary = this.getOrCreateShard(explicitId, explicitName, triggers, nowIso)
      const secondaries = [...this.shards.values()]
        .filter(shard => shard.id !== primary.id && this.scoreShardMatch(shard, text) >= 6)
        .slice(0, 2)
      return { primary, secondaries }
    }

    const scored = [...this.shards.values()]
      .map(shard => ({ shard, score: this.scoreShardMatch(shard, text) }))
      .filter(item => item.score >= 4)
      .sort((a, b) => b.score - a.score)

    if (scored.length > 0) {
      const primary = scored[0].shard
      const secondaries = scored
        .slice(1)
        .filter(item => item.score >= 6)
        .map(item => item.shard)
        .slice(0, 2)
      return { primary, secondaries }
    }

    const candidates = extractCandidateLabels(text)
    if (candidates.length === 0)
      return { primary: undefined, secondaries: [] }

    const primaryLabel = candidates[0]
    const primary = this.getOrCreateShard(slugifyProjectId(primaryLabel), primaryLabel, candidates, nowIso)
    const secondaries: ProjectShard[] = []
    if (candidates.length >= 2 && COUPLING_HINT_RE.test(text)) {
      const secondaryLabel = candidates[1]
      const secondaryId = slugifyProjectId(secondaryLabel)
      if (secondaryId !== primary.id) {
        const secondary = this.getOrCreateShard(secondaryId, secondaryLabel, [secondaryLabel], nowIso)
        secondaries.push(secondary)
      }
    }
    return { primary, secondaries }
  }

  ingestCompactedSlice(payload: DualPathIngestProjectSlicePayload): DualPathIngestProjectSliceResponse {
    this.ensureLoaded()
    const nowIso = this.now().toISOString()
    const updatedIds = new Set<string>()
    let coupledEdgesAdded = 0

    for (const slice of payload.slices) {
      const rawRedacted = redactSliceText(slice.text)
      const stripped = rawRedacted.replace(/\s+/g, ' ').trim()
      if (!stripped)
        continue
      const hasToolOrEvidence = Boolean(slice.evidenceId || slice.role === 'tool')
      if (!hasToolOrEvidence && (stripped.length < 12 || TRIVIAL_NOISE_RE.test(stripped)))
        continue

      const { primary, secondaries } = this.routeTargets(stripped, payload, nowIso)
      if (!primary)
        continue

      const isCorrection = slice.role === 'user' && CORRECTION_RE.test(stripped)
      if (isCorrection) {
        for (let i = 0; i < primary.coreLines.length; i++) {
          const line = primary.coreLines[i]
          if (!line.startsWith('[superseded]') && keywordOverlap(line, stripped) >= 0.3)
            primary.coreLines[i] = `[superseded] ${line}`
        }
        primary.intentRevision += 1
      }

      const bullet = cleanBulletLine(slice.role, stripped, slice.toolName, slice.evidenceId)
      if (!primary.coreLines.includes(bullet))
        primary.coreLines.push(bullet)

      if (slice.evidenceId?.trim() && !primary.evidenceIds.includes(slice.evidenceId.trim())) {
        primary.evidenceIds.push(slice.evidenceId.trim())
        if (primary.evidenceIds.length > this.maxEvidenceIds)
          primary.evidenceIds.shift()
      }

      primary.updatedAt = nowIso
      this.rolloverCoreOverflow(primary, nowIso)
      updatedIds.add(primary.id)
      this.dirtyIds.add(primary.id)
      const deltas = this.pendingDeltas.get(primary.id) ?? []
      deltas.push(bullet)
      this.pendingDeltas.set(primary.id, deltas.slice(-8))

      for (const secondary of secondaries) {
        const contract = truncate(stripped, MAX_CONTRACT_CHARS)
        coupledEdgesAdded += this.addCouplingEdge(primary, secondary, contract, nowIso)
        updatedIds.add(secondary.id)
      }
    }

    for (const id of updatedIds) {
      const shard = this.shards.get(id)
      if (shard)
        this.persistShard(shard)
    }

    if (this.dirtyIds.size > 0 && this.consolidator)
      this.scheduleIdleConsolidation()

    this.emit('ingested', { updatedProjectIds: [...updatedIds], coupledEdgesAdded })
    return {
      ok: true,
      updatedProjectIds: [...updatedIds],
      coupledEdgesAdded,
    }
  }

  scheduleIdleConsolidation(): void {
    if (!this.consolidator || this.dirtyIds.size === 0 || this.activeConsolidation)
      return
    if (this.idleTimer)
      clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      void this.runOneIdleConsolidation()
    }, this.idleConsolidateMs)
    if (typeof this.idleTimer.unref === 'function')
      this.idleTimer.unref()
  }

  async runOneIdleConsolidation(): Promise<boolean> {
    if (!this.consolidator || this.activeConsolidation)
      return false
    const nextId = this.dirtyIds.values().next().value
    if (!nextId)
      return false
    const shard = this.shards.get(nextId)
    if (!shard) {
      this.dirtyIds.delete(nextId)
      this.pendingDeltas.delete(nextId)
      return false
    }

    const deltas = this.pendingDeltas.get(nextId) ?? []
    const expectedRevision = shard.intentRevision
    const controller = new AbortController()
    this.activeConsolidation = { controller, projectId: nextId, expectedRevision }

    const prompt = [
      `Consolidate the core summary of project "${shard.name}" into concise bullet points (each line starting with "- ", at most 8 lines, total length under ${this.maxCoreChars - 100} characters).`,
      'Keep verified facts, file paths, key decisions, and open to-dos; keep the [superseded] conflict markers; do not invent facts that never appeared, and do not copy long details from other coupled projects.',
      '',
      'Current core summary:',
      shard.coreLines.map(line => `- ${line}`).join('\n'),
      '',
      'Latest incremental slices:',
      deltas.map(line => `- ${line}`).join('\n'),
    ].join('\n')

    try {
      const response = await this.consolidator(prompt, controller.signal)
      if (controller.signal.aborted)
        return false
      const latest = this.shards.get(nextId)
      if (!latest || latest.intentRevision !== expectedRevision) {
        this.emit('consolidation_discarded', { projectId: nextId, reason: 'revision_changed' })
        return false
      }
      const nextLines = (response ?? '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.startsWith('- '))
        .map(line => truncate(line.slice(2).trim(), MAX_LINE_CHARS))
        .filter(Boolean)
        .slice(0, 8)
      if (nextLines.length === 0) {
        this.dirtyIds.delete(nextId)
        this.pendingDeltas.delete(nextId)
        this.emit('consolidation_discarded', { projectId: nextId, reason: 'empty_output' })
        return false
      }
      latest.coreLines = nextLines
      latest.updatedAt = this.now().toISOString()
      this.rolloverCoreOverflow(latest, latest.updatedAt)
      this.persistShard(latest)
      this.dirtyIds.delete(nextId)
      this.pendingDeltas.delete(nextId)
      this.emit('consolidated', { projectId: nextId, lineCount: nextLines.length })
      return true
    }
    catch (error) {
      if (!controller.signal.aborted)
        this.emit('consolidation_error', { projectId: nextId, error: String(error) })
      return false
    }
    finally {
      if (this.activeConsolidation?.controller === controller)
        this.activeConsolidation = undefined
    }
  }

  /**
   * Renders the compact Skill-style catalog injected into system prompts so even a fresh LLM
   * session knows what project dossiers exist without paying full dossier token cost.
   */
  formatSkillIndexPrompt(options?: { maxProjects?: number, enabled?: boolean }): string {
    if (options?.enabled === false)
      return ''
    this.ensureLoaded()
    if (this.shards.size === 0)
      return ''
    const maxProjects = options?.maxProjects ?? DEFAULT_MAX_INDEX_PROJECTS
    const entries = this.listProjects().slice(0, maxProjects)
    const lines = [
      '## Project dossiers available on demand (Skill index)',
      'This is only a lightweight catalog; to fetch a project\'s core facts or historical archive, call `dual_path_project_activate`. If dossier content conflicts with live tool receipts, always trust the live tool receipts.',
    ]
    for (const entry of entries) {
      let line = `- \`${entry.id}\` (${entry.name}): role=${entry.role} | when to activate=${entry.whenToUse}`
      if (entry.coupledWith.length > 0) {
        const contractPreview = entry.couplingNotes
          .slice(0, 2)
          .map(note => `${note.targetId}: ${truncate(note.contract, 48)}`)
          .join('; ')
        line += ` | coupled=[${entry.coupledWith.join(', ')}]${contractPreview ? ` (${contractPreview})` : ''}`
      }
      lines.push(line)
    }
    return lines.join('\n')
  }

  activate(payload: DualPathProjectActivatePayload): DualPathProjectActivateResponse {
    this.ensureLoaded()
    const projectId = payload.projectId?.trim()
    const archiveSectionId = payload.archiveSection?.trim()
    const query = payload.query?.trim()

    if (projectId) {
      const shard = this.shards.get(projectId)
      if (!shard) {
        return {
          ok: false,
          mode: archiveSectionId ? 'archive' : 'core',
          error: `Project shard "${projectId}" not found.`,
        }
      }
      if (archiveSectionId) {
        const section = shard.archiveSections.find(item => item.id === archiveSectionId)
        if (!section) {
          return {
            ok: false,
            mode: 'archive',
            error: `Archive section "${archiveSectionId}" not found in "${projectId}".`,
          }
        }
        return {
          ok: true,
          mode: 'archive',
          detail: toDetail(shard, section),
        }
      }
      return {
        ok: true,
        mode: 'core',
        detail: toDetail(shard),
      }
    }

    if (query) {
      const limit = Math.min(Math.max(payload.limit ?? 2, 1), 5)
      const ranked = [...this.shards.values()]
        .map(shard => ({ shard, score: this.scoreShardMatch(shard, query) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score || b.shard.updatedAt.localeCompare(a.shard.updatedAt))
        .slice(0, limit)
        .map(item => toDetail(item.shard))
      return {
        ok: true,
        mode: 'search',
        matches: ranked,
      }
    }

    return {
      ok: true,
      mode: 'index',
      projects: this.listProjects(),
    }
  }
}

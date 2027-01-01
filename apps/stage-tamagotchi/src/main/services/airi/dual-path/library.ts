import type {
  DualPathLibraryCardEntry,
  DualPathLibraryLane,
  DualPathLibraryLookupPayload,
  DualPathLibraryLookupResponse,
  DualPathLibraryTocEntry,
} from '../../../../shared/eventa/dual-path'

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

export type LibraryLane = DualPathLibraryLane

export interface LibraryCard {
  id: string
  title: string
  lane: LibraryLane
  priority: number
  enabled: boolean
  preTurn: boolean
  safeForUnknownOutcome: boolean
  triggers: string[]
  errorPatterns: string[]
  commandPatterns: string[]
  doText: string
  avoidText: string
  whyText: string
  body: string
  source: 'builtin' | 'user'
  filePath?: string
}

export interface LibraryMatchResult {
  card: LibraryCard
  score: number
  matchedSignals: string[]
  formattedHint: string
}

export interface LibraryPreTurnMatchResult {
  cards: LibraryCard[]
  formattedPrompt: string
}

export interface LibraryCardStats {
  errorHintCount: number
  preTurnHintCount: number
  lookupCount: number
  rescuedCount: number
  lastUsedAt?: string
}

export interface OperationalLibraryOptions {
  userDir?: string
  builtinCards?: LibraryCard[]
  statsPath?: string
}

const STATS_FILENAME = '.library-stats.json'
const DEFAULT_ERROR_HINT_MAX_CHARS = 280
const DEFAULT_PRETURN_MAX_CHARS = 220

const USER_LIBRARY_README = `# AIRI Operational Reference Library

Drop \`.md\` cards into the \`terminal/\` or \`desktop/\` directory here and they take effect immediately, no AIRI restart needed.
If a card's \`id\` matches a built-in card, the user card overrides the built-in version; set \`enabled: false\` to disable a built-in card.

## Card template

\`\`\`markdown
---
id: my-custom-tip
title: A short descriptive title
lane: terminal
priority: 90
preTurn: false
safeForUnknownOutcome: false
triggers: [keyword1, keyword2]
errorPatterns: [error keyword, exit code 124]
commandPatterns: [-Recurse, Get-ChildItem]
---
- **Do**: what the agent should do
- **Avoid**: which approach to skip
- **Why**: the reason (helps the model generalize)
\`\`\`
`

const BUILTIN_CARD_FILES = import.meta.glob('./libraries/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

function safeSerialize(value: unknown): string {
  if (value === undefined || value === null)
    return ''
  if (typeof value === 'string')
    return value
  try {
    return JSON.stringify(value)
  }
  catch {
    return ''
  }
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === '\'' && last === '\''))
      return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1)
  if (!inner.trim())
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
      const cleaned = current.trim()
      if (cleaned)
        items.push(cleaned)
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

function parseFrontmatter(block: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  const lines = block.split(/\r?\n/)
  let activeArrayKey: string | undefined

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue

    if (activeArrayKey && trimmed.startsWith('- ')) {
      const list = Array.isArray(result[activeArrayKey]) ? result[activeArrayKey] as string[] : []
      const item = unquoteScalar(trimmed.slice(2))
      if (item)
        list.push(item)
      result[activeArrayKey] = list
      continue
    }

    const colonIdx = rawLine.indexOf(':')
    if (colonIdx <= 0) {
      activeArrayKey = undefined
      continue
    }
    const key = rawLine.slice(0, colonIdx).trim()
    const rawValue = rawLine.slice(colonIdx + 1).trim()
    if (!key) {
      activeArrayKey = undefined
      continue
    }
    if (!rawValue) {
      result[key] = []
      activeArrayKey = key
      continue
    }
    activeArrayKey = undefined
    if (rawValue.startsWith('[') && rawValue.endsWith(']'))
      result[key] = parseInlineArray(rawValue)
    else
      result[key] = unquoteScalar(rawValue)
  }

  return result
}

function parseLane(raw: string | undefined, relativePath: string): LibraryLane {
  if (raw === 'terminal' || raw === 'desktop' || raw === 'general')
    return raw
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase()
  if (normalized.includes('/terminal/') || normalized.startsWith('terminal/'))
    return 'terminal'
  if (normalized.includes('/desktop/') || normalized.startsWith('desktop/'))
    return 'desktop'
  return 'general'
}

function parseBool(value: string | string[] | undefined, fallback: boolean): boolean {
  if (typeof value !== 'string')
    return fallback
  const lower = value.toLowerCase()
  if (lower === 'true' || lower === 'yes' || lower === '1')
    return true
  if (lower === 'false' || lower === 'no' || lower === '0')
    return false
  return fallback
}

function parsePriority(value: string | string[] | undefined): number {
  if (typeof value !== 'string')
    return 50
  const num = Number.parseInt(value, 10)
  if (!Number.isFinite(num))
    return 50
  return Math.max(1, Math.min(100, num))
}

function parseStringArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value))
    return value.map(item => item.trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim())
    return value.split(',').map(item => item.trim()).filter(Boolean)
  return []
}

function parseBodySections(body: string): { doText: string, avoidText: string, whyText: string } {
  let doText = ''
  let avoidText = ''
  let whyText = ''
  const doRe = /^[-*]\s*(?:\*\*Do\*\*|Do)\s*:\s*(\S.*)$/i
  const avoidRe = /^[-*]\s*(?:\*\*Avoid\*\*|Avoid)\s*:\s*(\S.*)$/i
  const whyRe = /^[-*]\s*(?:\*\*Why\*\*|Why)\s*:\s*(\S.*)$/i

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line)
      continue
    const doMatch = line.match(doRe)
    if (doMatch?.[1]) {
      doText = doMatch[1].trim()
      continue
    }
    const avoidMatch = line.match(avoidRe)
    if (avoidMatch?.[1]) {
      avoidText = avoidMatch[1].trim()
      continue
    }
    const whyMatch = line.match(whyRe)
    if (whyMatch?.[1]) {
      whyText = whyMatch[1].trim()
    }
  }

  return { doText, avoidText, whyText }
}

function isIgnoredMarkdownPath(filePath: string): boolean {
  const name = basename(filePath)
  const lower = name.toLowerCase()
  return !lower.endsWith('.md') || lower === 'readme.md' || name.startsWith('.') || name.startsWith('_')
}

export function parseLibraryCardMarkdown(
  raw: string,
  meta: { relativePath: string, source: 'builtin' | 'user', filePath?: string },
): LibraryCard | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.replace(/^\uFEFF/, '')
  const match = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match)
    return undefined

  const frontmatter = parseFrontmatter(match[1])
  const body = (match[2] ?? '').trim()
  const rawId = typeof frontmatter.id === 'string' ? frontmatter.id.trim() : ''
  const rawTitle = typeof frontmatter.title === 'string' ? frontmatter.title.trim() : ''
  if (!rawId || !rawTitle)
    return undefined

  const lane = parseLane(typeof frontmatter.lane === 'string' ? frontmatter.lane.trim().toLowerCase() : undefined, meta.relativePath)
  const enabled = parseBool(frontmatter.enabled, true)
  const { doText, avoidText, whyText } = parseBodySections(body)

  // Allow user cards with `enabled: false` to disable a built-in card without requiring body bullets.
  if (enabled && !doText && !avoidText && !whyText)
    return undefined

  return {
    id: rawId,
    title: rawTitle,
    lane,
    priority: parsePriority(frontmatter.priority),
    enabled,
    preTurn: parseBool(frontmatter.preTurn, false),
    safeForUnknownOutcome: parseBool(frontmatter.safeForUnknownOutcome, false),
    triggers: parseStringArray(frontmatter.triggers),
    errorPatterns: parseStringArray(frontmatter.errorPatterns),
    commandPatterns: parseStringArray(frontmatter.commandPatterns),
    doText,
    avoidText,
    whyText,
    body,
    source: meta.source,
    ...(meta.filePath ? { filePath: meta.filePath } : {}),
  }
}

function truncateClean(text: string, maxChars: number): string {
  if (text.length <= maxChars)
    return text
  if (maxChars <= 1)
    return '…'
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

export function formatErrorHint(card: LibraryCard, maxChars = DEFAULT_ERROR_HINT_MAX_CHARS): string {
  const lines = [
    `[Library reference: ${card.id}] ${card.title}`,
    card.doText ? `Do: ${card.doText}` : '',
    card.avoidText ? `Avoid: ${card.avoidText}` : '',
    card.whyText ? `Why: ${card.whyText}` : '',
  ].filter(Boolean)
  return truncateClean(lines.join('\n'), maxChars)
}

export function formatPreTurnHint(cards: LibraryCard[], maxChars = DEFAULT_PRETURN_MAX_CHARS): string {
  const parts = cards.map((card) => {
    const avoid = card.avoidText ? ` (avoid: ${card.avoidText})` : ''
    return `${card.title}: do ${card.doText}${avoid}`
  })
  return truncateClean(`[Pitfall reference] ${parts.join('; ')}`, maxChars)
}

function patternMatches(pattern: string, haystackLower: string): boolean {
  const trimmed = pattern.trim()
  if (!trimmed)
    return false
  const regexMatch = trimmed.match(/^\/(.+)\/([a-z]*)$/)
  if (regexMatch?.[1]) {
    try {
      const flags = regexMatch[2].includes('i') ? regexMatch[2] : `${regexMatch[2]}i`
      return new RegExp(regexMatch[1], flags).test(haystackLower)
    }
    catch {
      return false
    }
  }
  return haystackLower.includes(trimmed.toLowerCase())
}

function buildSearchTokens(query: string): string[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed)
    return []
  const tokens = new Set<string>([trimmed])
  const asciiWords = trimmed.match(/[a-z0-9_.-]{2,}/g) ?? []
  for (const word of asciiWords)
    tokens.add(word)
  const cjkRuns = trimmed.match(/[\u4E00-\u9FFF]+/g) ?? []
  for (const run of cjkRuns) {
    tokens.add(run)
    if (run.length >= 2) {
      for (let i = 0; i <= run.length - 2; i++)
        tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens]
}

function collectMarkdownFiles(rootDir: string): string[] {
  if (!existsSync(rootDir))
    return []
  const files: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: string[]
    try {
      entries = readdirSync(current)
    }
    catch {
      continue
    }
    for (const entry of entries) {
      if (entry.startsWith('.') || entry.startsWith('_'))
        continue
      const fullPath = join(current, entry)
      let st
      try {
        st = statSync(fullPath)
      }
      catch {
        continue
      }
      if (st.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      if (st.isFile() && !isIgnoredMarkdownPath(fullPath))
        files.push(fullPath)
    }
  }
  return files.sort((a, b) => a.localeCompare(b))
}

function loadBuiltinCards(): LibraryCard[] {
  const cards: LibraryCard[] = []
  const paths = Object.keys(BUILTIN_CARD_FILES).sort((a, b) => a.localeCompare(b))
  for (const relPath of paths) {
    if (isIgnoredMarkdownPath(relPath))
      continue
    const raw = BUILTIN_CARD_FILES[relPath]
    const parsed = parseLibraryCardMarkdown(raw, { relativePath: relPath, source: 'builtin' })
    if (parsed)
      cards.push(parsed)
  }
  return cards
}

function toCardEntry(card: LibraryCard): DualPathLibraryCardEntry {
  return {
    id: card.id,
    title: card.title,
    lane: card.lane,
    source: card.source,
    doText: card.doText,
    avoidText: card.avoidText,
    whyText: card.whyText,
  }
}

function toTocEntry(card: LibraryCard): DualPathLibraryTocEntry {
  return {
    id: card.id,
    title: card.title,
    lane: card.lane,
    source: card.source,
  }
}

function emptyStats(): LibraryCardStats {
  return {
    errorHintCount: 0,
    preTurnHintCount: 0,
    lookupCount: 0,
    rescuedCount: 0,
  }
}

export class OperationalLibrary {
  private readonly userDir?: string
  private readonly statsPath?: string
  private readonly builtinCards: LibraryCard[]
  private cachedFingerprint?: string
  private cachedCards: LibraryCard[] = []
  private stats: Record<string, LibraryCardStats> = {}

  constructor(options: OperationalLibraryOptions = {}) {
    this.userDir = options.userDir
    this.statsPath = options.statsPath ?? (options.userDir ? join(options.userDir, STATS_FILENAME) : undefined)
    this.builtinCards = options.builtinCards ?? loadBuiltinCards()
    this.loadStats()
  }

  ensureUserLibraryScaffold(): void {
    if (!this.userDir)
      return
    try {
      mkdirSync(join(this.userDir, 'terminal'), { recursive: true })
      mkdirSync(join(this.userDir, 'desktop'), { recursive: true })
      const readmePath = join(this.userDir, 'README.md')
      if (!existsSync(readmePath))
        writeFileSync(readmePath, USER_LIBRARY_README, 'utf8')
    }
    catch {
      // Never block main startup if user shelf directory is read-only.
    }
  }

  private loadStats(): void {
    if (!this.statsPath || !existsSync(this.statsPath))
      return
    try {
      const parsed = JSON.parse(readFileSync(this.statsPath, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        this.stats = parsed as Record<string, LibraryCardStats>
    }
    catch {
      this.stats = {}
    }
  }

  private persistStats(): void {
    if (!this.statsPath)
      return
    try {
      mkdirSync(this.userDir ?? join(this.statsPath, '..'), { recursive: true })
      writeFileSync(this.statsPath, JSON.stringify(this.stats, null, 2), 'utf8')
    }
    catch {
      // Best-effort telemetry only.
    }
  }

  private touchStats(cardId: string, field: 'errorHintCount' | 'preTurnHintCount' | 'lookupCount' | 'rescuedCount'): void {
    const current = this.stats[cardId] ?? emptyStats()
    current[field] = (current[field] ?? 0) + 1
    current.lastUsedAt = new Date().toISOString()
    this.stats[cardId] = current
    this.persistStats()
  }

  recordRescue(cardId: string): void {
    if (!cardId)
      return
    this.touchStats(cardId, 'rescuedCount')
  }

  getStats(): Record<string, LibraryCardStats> {
    const copy: Record<string, LibraryCardStats> = {}
    for (const [id, entry] of Object.entries(this.stats))
      copy[id] = { ...entry }
    return copy
  }

  getCards(): LibraryCard[] {
    const userDir = this.userDir
    if (!userDir || !existsSync(userDir)) {
      if (this.cachedFingerprint !== '__builtin_only__') {
        this.cachedFingerprint = '__builtin_only__'
        this.cachedCards = this.builtinCards.filter(card => card.enabled)
      }
      return this.cachedCards
    }

    const files = collectMarkdownFiles(userDir)
    const fingerprintParts: string[] = []
    for (const filePath of files) {
      try {
        const st = statSync(filePath)
        fingerprintParts.push(`${relative(userDir, filePath)}:${st.mtimeMs}:${st.size}`)
      }
      catch {
        // Skip disappearing file.
      }
    }
    const fingerprint = fingerprintParts.join('|')
    if (fingerprint === this.cachedFingerprint)
      return this.cachedCards

    const merged = new Map<string, LibraryCard>()
    for (const card of this.builtinCards)
      merged.set(card.id, card)

    for (const filePath of files) {
      try {
        const raw = readFileSync(filePath, 'utf8')
        const parsed = parseLibraryCardMarkdown(raw, {
          relativePath: relative(userDir, filePath),
          source: 'user',
          filePath,
        })
        if (parsed)
          merged.set(parsed.id, parsed)
      }
      catch {
        // Skip unreadable or malformed user cards gracefully.
      }
    }

    this.cachedFingerprint = fingerprint
    this.cachedCards = [...merged.values()].filter(card => card.enabled)
    return this.cachedCards
  }

  matchForError(input: {
    tool: string
    command?: string
    args?: Record<string, unknown>
    errorText: string
    reasonCode?: string
    isUnknownOutcome?: boolean
  }): LibraryMatchResult | undefined {
    if (input.reasonCode === 'approval_pending' || input.reasonCode === 'approval_not_granted')
      return undefined

    const allowedLanes: LibraryLane[] = input.tool === 'terminal_exec'
      ? ['terminal', 'general']
      : input.tool.startsWith('computer_')
        ? ['desktop', 'general']
        : ['terminal', 'desktop', 'general']

    const errHaystack = `${input.reasonCode ?? ''}\n${input.errorText}`.toLowerCase()
    const cmdHaystack = `${input.command ?? ''}\n${safeSerialize(input.args)}`.toLowerCase()
    const allHaystack = `${cmdHaystack}\n${errHaystack}`

    const candidates: Array<{ card: LibraryCard, score: number, matchedSignals: string[] }> = []
    for (const card of this.getCards()) {
      if (!allowedLanes.includes(card.lane))
        continue
      if (input.isUnknownOutcome && !card.safeForUnknownOutcome)
        continue

      const matchedSignals: string[] = []
      let score = 0
      let errorHits = 0

      for (const pat of new Set(card.errorPatterns)) {
        if (patternMatches(pat, errHaystack)) {
          errorHits += 1
          score += 6
          matchedSignals.push(`err:${pat}`)
        }
      }
      if (errorHits === 0 && (!input.isUnknownOutcome || !card.safeForUnknownOutcome))
        continue

      for (const pat of new Set(card.commandPatterns)) {
        if (patternMatches(pat, cmdHaystack)) {
          score += 5
          matchedSignals.push(`cmd:${pat}`)
        }
      }
      for (const trigger of new Set(card.triggers)) {
        if (patternMatches(trigger, allHaystack)) {
          score += 2
          matchedSignals.push(`trg:${trigger}`)
        }
      }

      if (input.isUnknownOutcome && card.safeForUnknownOutcome && errorHits === 0) {
        score += 1
        matchedSignals.push('unknown_safe')
      }

      candidates.push({ card, score, matchedSignals })
    }

    if (candidates.length === 0)
      return undefined

    candidates.sort((a, b) => {
      if (b.score !== a.score)
        return b.score - a.score
      if (b.card.priority !== a.card.priority)
        return b.card.priority - a.card.priority
      if (a.card.source !== b.card.source)
        return a.card.source === 'user' ? -1 : 1
      return a.card.id.localeCompare(b.card.id)
    })

    const winner = candidates[0]
    this.touchStats(winner.card.id, 'errorHintCount')
    return {
      card: winner.card,
      score: winner.score,
      matchedSignals: winner.matchedSignals,
      formattedHint: formatErrorHint(winner.card),
    }
  }

  matchForTurn(input: {
    lane: 'terminal' | 'desktop'
    userText: string
    maxCards?: number
    maxChars?: number
  }): LibraryPreTurnMatchResult | undefined {
    const haystack = input.userText.trim().toLowerCase()
    if (!haystack)
      return undefined

    const maxCards = Math.max(1, input.maxCards ?? 1)
    const maxChars = input.maxChars ?? DEFAULT_PRETURN_MAX_CHARS

    const scored: Array<{ card: LibraryCard, score: number }> = []
    for (const card of this.getCards()) {
      if (!card.preTurn)
        continue
      if (card.lane !== input.lane && card.lane !== 'general')
        continue
      let score = 0
      for (const trigger of new Set(card.triggers)) {
        if (patternMatches(trigger, haystack))
          score += 3
      }
      if (score >= 3)
        scored.push({ card, score })
    }

    if (scored.length === 0)
      return undefined

    scored.sort((a, b) => {
      if (b.score !== a.score)
        return b.score - a.score
      if (b.card.priority !== a.card.priority)
        return b.card.priority - a.card.priority
      if (a.card.source !== b.card.source)
        return a.card.source === 'user' ? -1 : 1
      return a.card.id.localeCompare(b.card.id)
    })

    const chosen = scored.slice(0, maxCards).map(item => item.card)
    for (const card of chosen)
      this.touchStats(card.id, 'preTurnHintCount')

    return {
      cards: chosen,
      formattedPrompt: formatPreTurnHint(chosen, maxChars),
    }
  }

  lookup(input: DualPathLibraryLookupPayload = {}): DualPathLibraryLookupResponse {
    const laneFilter = input.lane && input.lane !== 'all' ? input.lane : undefined
    const cards = this.getCards().filter(card => !laneFilter || card.lane === laneFilter || card.lane === 'general')

    if (input.cardId?.trim()) {
      const target = this.getCards().find(card => card.id === input.cardId!.trim())
      if (!target) {
        return {
          ok: false,
          mode: 'card',
          cards: [],
          ...(this.userDir ? { userLibraryDir: this.userDir } : {}),
          error: `Library card not found: ${input.cardId.trim()}`,
        }
      }
      this.touchStats(target.id, 'lookupCount')
      return {
        ok: true,
        mode: 'card',
        cards: [toCardEntry(target)],
        ...(this.userDir ? { userLibraryDir: this.userDir } : {}),
      }
    }

    const rawQuery = input.query?.trim() ?? ''
    if (!rawQuery) {
      const toc = cards
        .slice()
        .sort((a, b) => (a.lane !== b.lane ? a.lane.localeCompare(b.lane) : b.priority - a.priority || a.id.localeCompare(b.id)))
        .map(toTocEntry)
      return {
        ok: true,
        mode: 'toc',
        cards: [],
        toc,
        ...(this.userDir ? { userLibraryDir: this.userDir } : {}),
      }
    }

    const limit = Math.max(1, Math.min(5, Math.trunc(input.limit ?? 3)))
    const tokens = buildSearchTokens(rawQuery)
    const ranked: Array<{ card: LibraryCard, score: number }> = []

    const queryLower = rawQuery.toLowerCase()
    for (const card of cards) {
      const idLower = card.id.toLowerCase()
      const titleLower = card.title.toLowerCase()
      const metaLower = [
        ...card.triggers,
        ...card.errorPatterns,
        ...card.commandPatterns,
      ].join('\n').toLowerCase()
      const bodyLower = `${card.doText}\n${card.avoidText}\n${card.whyText}`.toLowerCase()

      let score = 0
      const matchedMeta = new Set<string>()
      for (const trigger of new Set(card.triggers)) {
        const key = trigger.toLowerCase()
        if (patternMatches(trigger, queryLower) && !matchedMeta.has(key)) {
          matchedMeta.add(key)
          score += 3
        }
      }
      for (const pat of new Set(card.commandPatterns)) {
        const key = pat.toLowerCase()
        if (patternMatches(pat, queryLower) && !matchedMeta.has(key)) {
          matchedMeta.add(key)
          score += 4
        }
      }
      for (const token of tokens) {
        const weight = token.length >= 3 ? 2 : 1
        if (idLower.includes(token))
          score += 5 * weight
        if (titleLower.includes(token))
          score += 4 * weight
        if (!matchedMeta.has(token) && metaLower.includes(token)) {
          matchedMeta.add(token)
          score += 3 * weight
        }
        if (bodyLower.includes(token))
          score += 1 * weight
      }
      if (score > 0)
        ranked.push({ card, score })
    }

    ranked.sort((a, b) => {
      if (b.score !== a.score)
        return b.score - a.score
      if (b.card.priority !== a.card.priority)
        return b.card.priority - a.card.priority
      if (a.card.source !== b.card.source)
        return a.card.source === 'user' ? -1 : 1
      return a.card.id.localeCompare(b.card.id)
    })

    const selected = ranked.slice(0, limit).map(item => item.card)
    for (const card of selected)
      this.touchStats(card.id, 'lookupCount')

    return {
      ok: true,
      mode: 'search',
      cards: selected.map(toCardEntry),
      ...(this.userDir ? { userLibraryDir: this.userDir } : {}),
    }
  }
}

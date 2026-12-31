import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { resolveComputerUseConfig } from './config'
import { buildAgentExecutionContracts, createModelDecision } from './contracts/agent-execution'
import { allDescriptors } from './server/tool-descriptors/all'
import { validateDescriptor } from './server/tool-descriptors/types'
import { projectTranscript } from './transcript/projector'

const SRC_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = resolve(SRC_DIR, '..')
const KEBAB_TS_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9-]+)*\.ts$/
const SIDE_EFFECT_IMPORT_RE = /^import[ \t]+['"](\.[^'"]+)['"]/
const FROM_SPECIFIER_RE = /\bfrom[ \t]+['"](\.[^'"]+)['"]/
const PRIVATE_DATA_PATTERNS: Array<{ name: string, regex: RegExp }> = [
  { name: 'macos-user-home', regex: /\/Users\/(?!example-user\/|user\/)[\w.-]+\// },
  { name: 'windows-user-home', regex: /[A-Z]:\\Users\\(?!example-user\\|user\\)[\w.-]+\\/ },
  { name: 'local-airi-fork-path', regex: /[A-Z]:[\\/]+airi-fork/i },
  { name: 'local-research-path', regex: /[A-Z]:[\\/]+research/i },
  { name: 'openai-key-prefix', regex: /\bsk-(?!supersecret|test|example)[\w-]{12,}/ },
  { name: 'github-token-prefix', regex: /\bgh[pousr]_(?!1234567890|example)[A-Za-z0-9]{12,}/ },
  { name: 'aws-key-prefix', regex: /\bAKIA(?!IOSFODNN7EXAMPLE)[0-9A-Z]{16}\b/ },
]

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist')
        continue
      out.push(...walkFiles(full, exts))
    }
    else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

function resolveRelativeTs(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (candidate.endsWith('.ts') && existsSync(candidate))
      return candidate
  }
  return undefined
}

function findValueImportCycles(dir: string): string[] {
  const files = walkFiles(dir, ['.ts']).filter(f => !f.endsWith('.test.ts'))
  const fileSet = new Set(files)
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const deps: string[] = []
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line.startsWith('import ') && !line.startsWith('export '))
        continue
      if (line.startsWith('import type ') || line.startsWith('export type '))
        continue
      const specifier = SIDE_EFFECT_IMPORT_RE.exec(line)?.[1] ?? FROM_SPECIFIER_RE.exec(line)?.[1]
      if (!specifier)
        continue
      const target = resolveRelativeTs(file, specifier)
      if (target && fileSet.has(target))
        deps.push(target)
    }
    graph.set(file, deps)
  }

  const cycles: string[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []

  const dfs = (node: string) => {
    state.set(node, 'visiting')
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next)
      if (st === 'visiting') {
        const start = stack.indexOf(next)
        cycles.push([...stack.slice(start), next].map(p => relative(SRC_DIR, p)).join(' -> '))
      }
      else if (!st) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 'done')
  }

  for (const file of files) {
    if (!state.get(file))
      dfs(file)
  }
  return cycles
}

describe('computer-use-mcp contract hygiene', () => {
  it('enforces kebab-case filenames under src/', () => {
    const violations = walkFiles(SRC_DIR, ['.ts'])
      .map(full => relative(SRC_DIR, full).replace(/\\/g, '/'))
      .filter((rel) => {
        const base = rel.split('/').at(-1) ?? ''
        return !KEBAB_TS_RE.test(base)
      })
    expect(violations).toEqual([])
  })

  it('rejects private local paths and secret prefixes across package files', () => {
    const selfPath = fileURLToPath(import.meta.url)
    const findings: string[] = []
    for (const file of walkFiles(PKG_DIR, ['.ts', '.md', '.json'])) {
      if (resolve(file) === resolve(selfPath))
        continue
      const content = readFileSync(file, 'utf8')
      for (const pat of PRIVATE_DATA_PATTERNS) {
        if (pat.regex.test(content))
          findings.push(`${relative(PKG_DIR, file)}: ${pat.name}`)
      }
    }
    expect(findings).toEqual([])
  })

  it('has zero value-level circular imports in contracts, dual-path, and transcript', () => {
    const cycles = [
      ...findValueImportCycles(join(SRC_DIR, 'contracts')),
      ...findValueImportCycles(join(SRC_DIR, 'dual-path')),
      ...findValueImportCycles(join(SRC_DIR, 'transcript')),
    ]
    expect(cycles).toEqual([])
  })

  it('keeps tool descriptor registry valid with unique canonical names', () => {
    const seen = new Set<string>()
    for (const descriptor of allDescriptors) {
      validateDescriptor(descriptor)
      expect(descriptor.summary.trim().length).toBeGreaterThan(0)
      expect(seen.has(descriptor.canonicalName), `duplicate tool descriptor: ${descriptor.canonicalName}`).toBe(false)
      seen.add(descriptor.canonicalName)
    }
    expect(seen.size).toBeGreaterThan(0)
  })

  it('preserves secure defaults in resolveComputerUseConfig()', () => {
    const saved: Record<string, string | undefined> = {}
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('COMPUTER_USE_')) {
        saved[key] = process.env[key]
        delete process.env[key]
      }
    }
    try {
      const cfg = resolveComputerUseConfig()
      expect(cfg.executor).toBe('dry-run')
      expect(cfg.approvalMode).toBe('actions')
      for (const denied of ['1password', 'keychain', 'system settings', 'activity monitor', 'airi'])
        expect(cfg.denyApps).toContain(denied)
    }
    finally {
      for (const [key, val] of Object.entries(saved)) {
        if (val !== undefined)
          process.env[key] = val
      }
    }
  })

  it('separates delivered execution and unknown failures from business verification', () => {
    const decision = createModelDecision('computer_act', { kind: 'click', input: { x: 1, y: 2 } })
    const delivered = buildAgentExecutionContracts({
      result: {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { status: 'executed', policy: { requiresApproval: true } },
      },
      modelDecision: decision,
      authorizationSource: 'host',
    })
    expect(delivered.execution.status).toBe('delivered')
    expect(delivered.businessVerification.status).toBe('not_run')

    const failed = buildAgentExecutionContracts({
      result: {
        content: [{ type: 'text', text: 'err' }],
        structuredContent: { status: 'failed', policy: { requiresApproval: true } },
      },
      modelDecision: decision,
      authorizationSource: 'host',
    })
    expect(failed.execution.status).toBe('unknown')
    expect(failed.execution.doNotReplay).toBe(true)
  })

  it('keeps transcript projection free of orphan tool messages and keeps compacted role assistant', () => {
    const at = '2026-12-25T00:00:00.000Z'
    const res = projectTranscript([
      { id: 1, at, role: 'user', content: 'goal' },
      { id: 2, at, role: 'tool', toolCallId: 'orphan', content: 'orphan result' },
      { id: 3, at, role: 'assistant', content: 'old text' },
      { id: 4, at, role: 'assistant', content: 'latest text' },
    ], {
      maxFullToolBlocks: 0,
      maxFullTextBlocks: 1,
      maxCompactedBlocks: 4,
    })
    expect(res.messages.some(m => m.role === 'tool')).toBe(false)
    for (const msg of res.messages) {
      if (typeof msg.content === 'string' && msg.content.includes('Compacted transcript history'))
        expect(msg.role).toBe('assistant')
    }
  })
})

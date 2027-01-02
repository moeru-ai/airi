import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectShardManager } from './project-shards'

const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'airi-project-shards-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir)
      rmSync(dir, { recursive: true, force: true })
  }
})

describe('project shard manager', () => {
  it('routes evicted slices into per-project Markdown shards, redacts secrets, and reloads from disk', () => {
    const rootDir = makeTempDir()
    const manager = new ProjectShardManager({ rootDir })

    const res = manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'project-alpha',
      explicitProjectName: 'Project Alpha',
      slices: [
        {
          role: 'user',
          text: 'Project Alpha uses port 8080; the secret sk-1234567890abcdef12345678 must not be leaked.',
        },
        {
          role: 'tool',
          toolName: 'terminal_exec',
          evidenceId: 'ev-42',
          text: 'Server ready on port 8080 with evidenceId=ev-42',
        },
      ],
    })

    expect(res.ok).toBe(true)
    expect(res.updatedProjectIds).toEqual(['proj-project-alpha'])

    const rawFile = readFileSync(join(rootDir, 'proj-project-alpha.md'), 'utf8')
    expect(rawFile).not.toContain('sk-1234567890abcdef12345678')
    expect(rawFile).toContain('ev-42')

    // Reload from disk in a fresh manager instance (simulating new session / restart).
    const reloaded = new ProjectShardManager({ rootDir })
    const indexPrompt = reloaded.formatSkillIndexPrompt()
    expect(indexPrompt).toContain('proj-project-alpha')
    expect(indexPrompt).toContain('Project Alpha')
    expect(indexPrompt).toContain('dual_path_project_activate')
    expect(indexPrompt).toContain('always trust the live tool receipts')

    const core = reloaded.activate({ projectId: 'proj-project-alpha' })
    expect(core.ok).toBe(true)
    expect(core.mode).toBe('core')
    expect(core.detail?.evidenceIds).toContain('ev-42')
    expect(core.detail?.coreSummary).toContain('port 8080')
  })

  it('creates symmetric coupling edges instead of duplicating full details across coupled projects', () => {
    const rootDir = makeTempDir()
    const manager = new ProjectShardManager({ rootDir })

    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'project-a',
      explicitProjectName: 'Project A',
      slices: [{ role: 'user', text: 'Project A manages llama-server runtime and GPU gating.' }],
    })
    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'project-b',
      explicitProjectName: 'Project B',
      slices: [{ role: 'user', text: 'Project B renders desktop settings UI and IPC config.' }],
    })

    const coupledRes = manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'project-a',
      slices: [{
        role: 'user',
        text: 'Project A and Project B share the dual-path-config.json field contract; changes must be verified in sync.',
      }],
    })

    expect(coupledRes.coupledEdgesAdded).toBeGreaterThanOrEqual(2)
    const a = manager.activate({ projectId: 'proj-project-a' }).detail!
    const b = manager.activate({ projectId: 'proj-project-b' }).detail!
    expect(a.coupledWith).toContain('proj-project-b')
    expect(b.coupledWith).toContain('proj-project-a')
    expect(a.couplingNotes[0]?.contract).toContain('dual-path-config.json')
    expect(b.couplingNotes[0]?.contract).toContain('dual-path-config.json')
    // Project B core lines should stay concise and not copy Project A's full line.
    expect(b.coreSummary).not.toContain('manages llama-server runtime')
  })

  it('marks contradicted lines superseded and rolls overflowing Core Summary lines into Archive sections', () => {
    const rootDir = makeTempDir()
    const manager = new ProjectShardManager({ rootDir, maxCoreChars: 420 })

    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'gateway',
      explicitProjectName: 'Gateway',
      slices: [
        { role: 'user', text: 'Gateway backend uses HTTP polling by default for all state-sync requests.' },
      ],
    })
    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'gateway',
      slices: [
        { role: 'user', text: 'No, change the Gateway backend state-sync approach to WebSocket long connections.' },
      ],
    })

    const afterCorrection = manager.activate({ projectId: 'proj-gateway' }).detail!
    expect(afterCorrection.intentRevision).toBe(2)
    expect(afterCorrection.coreSummary).toContain('[superseded]')
    expect(afterCorrection.coreSummary).toContain('WebSocket')

    // Push enough lines to trigger overflow into archive-1.
    for (let i = 0; i < 6; i++) {
      manager.ingestCompactedSlice({
        sessionId: 's1',
        explicitProjectId: 'gateway',
        slices: [{
          role: 'assistant',
          text: `Gateway decision record ${i + 1}: verified keepalive timeout and reconnect backoff configuration details ${'X'.repeat(80)}`,
        }],
      })
    }

    const afterRollover = manager.activate({ projectId: 'proj-gateway' }).detail!
    expect(afterRollover.coreSummary.length).toBeLessThanOrEqual(460)
    expect(afterRollover.archiveSections.length).toBeGreaterThanOrEqual(1)

    const archive = manager.activate({
      projectId: 'proj-gateway',
      archiveSection: afterRollover.archiveSections[0],
    })
    expect(archive.ok).toBe(true)
    expect(archive.mode).toBe('archive')
    expect(archive.detail?.archiveContent).toBeTruthy()
  })

  it('aborts in-flight LLM consolidation when foreground becomes busy and discards stale revision output', async () => {
    const rootDir = makeTempDir()
    let capturedSignal: AbortSignal | undefined
    let resolveDeferred: ((value: string) => void) | undefined

    const manager = new ProjectShardManager({
      rootDir,
      idleConsolidateMs: 10,
      consolidator: (_prompt, signal) => new Promise<string>((resolve) => {
        capturedSignal = signal
        resolveDeferred = resolve
      }),
    })

    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'worker',
      explicitProjectName: 'Worker',
      slices: [{ role: 'user', text: 'Worker uses CUDA device 0 for inference and training jobs.' }],
    })

    const runPromise = manager.runOneIdleConsolidation()
    expect(capturedSignal?.aborted).toBe(false)

    manager.notifyForegroundBusy()
    expect(capturedSignal?.aborted).toBe(true)

    resolveDeferred?.('- Consolidated stale summary')
    const applied = await runPromise
    expect(applied).toBe(false)
    expect(manager.activate({ projectId: 'proj-worker' }).detail?.coreSummary).not.toContain('Consolidated stale summary')
  })

  it('returns empty Skill index when disabled or empty', () => {
    const rootDir = makeTempDir()
    const manager = new ProjectShardManager({ rootDir })
    expect(manager.formatSkillIndexPrompt()).toBe('')

    manager.ingestCompactedSlice({
      sessionId: 's1',
      explicitProjectId: 'bench',
      explicitProjectName: 'Bench',
      slices: [{ role: 'user', text: 'Bench records baseline metrics without leaking.' }],
    })
    expect(manager.formatSkillIndexPrompt({ enabled: false })).toBe('')
    expect(manager.formatSkillIndexPrompt({ enabled: true })).toContain('proj-bench')
  })

  it('caps consolidated summary to 8 lines and clears dirty queue on empty output', async () => {
    const rootDir = makeTempDir()
    const events: Array<{ event: string, detail?: Record<string, unknown> }> = []
    let mode: 'overflow' | 'empty' = 'overflow'
    const manager = new ProjectShardManager({
      rootDir,
      idleConsolidateMs: 10,
      onEvent: (event, detail) => events.push({ event, detail }),
      consolidator: async () => mode === 'overflow'
        ? Array.from({ length: 12 }, (_, idx) => `- point ${idx + 1}`).join('\n')
        : 'unformatted text without bullets',
    })
    manager.ingestCompactedSlice({ sessionId: 's1', explicitProjectId: 'cap-test', explicitProjectName: 'CapTest', slices: [{ role: 'user', text: 'CapTest verifies eight-line limit.' }] })
    expect(await manager.runOneIdleConsolidation()).toBe(true)
    const core = manager.activate({ projectId: 'proj-cap-test' }).detail?.coreSummary ?? ''
    expect(core.split('\n').filter(line => line.startsWith('- '))).toHaveLength(8)

    mode = 'empty'
    manager.ingestCompactedSlice({ sessionId: 's1', explicitProjectId: 'cap-test', slices: [{ role: 'user', text: 'CapTest receives unformatted output.' }] })
    expect(await manager.runOneIdleConsolidation()).toBe(false)
    expect(events.some(e => e.event === 'consolidation_discarded' && e.detail?.reason === 'empty_output')).toBe(true)
    expect(await manager.runOneIdleConsolidation()).toBe(false)
  })
})

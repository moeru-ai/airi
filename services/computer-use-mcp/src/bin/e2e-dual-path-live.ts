/* eslint-disable no-console */
import type {
  DecisionCandidate,
  DecisionInputSnapshot,
  VerifiedExecutionReceipt,
} from '../dual-path'

import assert from 'node:assert/strict'
import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { errorMessageFrom } from '@moeru/std'

import {
  ClosedApiProvider,
  CognitiveSidecarStore,
  DualLineCompactor,
  DualPathOrchestrator,
  OpenLocalClient,
  StratifiedReplayBuffer,
} from '../dual-path'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '../../../..')
const GPU_SERVER_SCRIPT = resolve(REPO_ROOT, 'services/open-model-inference/server.py')
const DEFAULT_PYTHON_EXE = process.env.COMPUTER_USE_PYTHON?.trim() || 'python3'
const DEFAULT_MODEL_PATH = process.env.COMPUTER_USE_MODEL_PATH?.trim() || ''
const DEFAULT_ADAPTER_PATH = process.env.COMPUTER_USE_ADAPTER_PATH?.trim() || ''

const SYSTEM_PROMPT = [
  '你负责选择下一步操作。根据用户要求和两次真实观察选择一个候选。',
  '目标不能唯一确定时请求澄清。只输出一个大写字母 X、Y 或 Z，不要解释。',
].join('')

interface ReadyPayload {
  ready: boolean
  host: string
  port: number
  gpu: string
  allParamsOnCuda: boolean
  vramFreeMb: number
}

async function startGpuInferenceServer(): Promise<{
  port: number
  ready: ReadyPayload
  close: () => Promise<void>
}> {
  const pythonExe = process.env.AIRI_OPEN_MODEL_PYTHON || (existsSync(DEFAULT_PYTHON_EXE) ? DEFAULT_PYTHON_EXE : 'python')
  const modelPath = process.env.AIRI_OPEN_MODEL_PATH || DEFAULT_MODEL_PATH
  const adapterPath = process.env.AIRI_OPEN_MODEL_ADAPTER || DEFAULT_ADAPTER_PATH

  const child = spawn(
    pythonExe,
    [
      '-B',
      '-X',
      'utf8',
      GPU_SERVER_SCRIPT,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--model',
      modelPath,
      '--adapter',
      adapterPath,
      '--profile',
      'a5-t3',
      '--min-free-vram-mb',
      '6800',
    ],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )

  let stderrBuf = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderrBuf += chunk
  })

  const ready = await new Promise<ReadyPayload>((resolveReady, rejectReady) => {
    let stdoutBuf = ''
    const timer = setTimeout(() => {
      rejectReady(new Error(`Timed out waiting for GPU inference server ready.\nstderr:\n${stderrBuf}`))
    }, 180_000)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{'))
          continue
        try {
          const parsed = JSON.parse(trimmed) as ReadyPayload
          if (parsed.ready && parsed.port > 0) {
            clearTimeout(timer)
            resolveReady(parsed)
            return
          }
        }
        catch {
          // Ignore non-JSON log lines
        }
      }
    })

    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectReady(new Error(`GPU inference server exited early with code ${code}.\nstderr:\n${stderrBuf}`))
    })
  })

  const close = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([
        new Promise<void>(res => child.once('exit', () => res())),
        new Promise<void>(res => setTimeout(res, 5000)),
      ])
      if (child.exitCode === null)
        child.kill('SIGKILL')
    }
  }

  return { port: ready.port, ready, close }
}

async function startMockClosedApiServer(): Promise<{
  baseUrl: string
  getCallCount: () => number
  close: () => Promise<void>
}> {
  let callCount = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/chat/completions')) {
      res.writeHead(404)
      res.end()
      return
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      callCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: `chatcmpl-mock-${callCount}`,
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'X' },
          finish_reason: 'stop',
        }],
        requestBytes: Buffer.byteLength(body),
      }))
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  assert(address && typeof address === 'object')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getCallCount: () => callCount,
    close: () => new Promise<void>(res => server.close(() => res())),
  }
}

async function main() {
  const gpuServer = await startGpuInferenceServer()
  const closedApiServer = await startMockClosedApiServer()

  try {
    console.log('[e2e-dual-path] GPU server ready:', JSON.stringify(gpuServer.ready))
    assert.equal(gpuServer.ready.allParamsOnCuda, true, 'Model parameters must all reside on CUDA')

    const openLocal = new OpenLocalClient({
      baseUrl: `http://127.0.0.1:${gpuServer.port}`,
      adapterProfile: 'a5-t3',
      timeoutMs: 60_000,
    })
    const health = await openLocal.health()
    assert.equal(health.ok, true)
    assert.equal(health.allParamsOnCuda, true)
    assert.equal(health.adapterProfile, 'a5-t3')
    assert.equal(health.hooksActive, 0)

    const closedApi = new ClosedApiProvider({
      baseUrl: closedApiServer.baseUrl,
      model: 'mock-closed-v1',
      timeoutMs: 10_000,
    })

    // Local persistent draft verifier backend
    const persistedDrafts: Record<string, { version: number, lastExecutionId?: string }> = {
      order_1: { version: 100 },
      order_2: { version: 200 },
      doc_z: { version: 301, lastExecutionId: 'exec-doc-z-301' },
    }
    let writeCount = 0
    let dropNextMutateResponse = false

    const sidecar = new CognitiveSidecarStore({
      scope: { project: 'airi-dual-path', session: 'live-e2e', generation: 1, task: 'verify-order-1' },
    })
    const compactor = new DualLineCompactor(async (prefixItems, signal) => {
      const compacted = await openLocal.compact(prefixItems, signal)
      assert.equal(compacted.adapterActive, false)
      assert.equal(compacted.hooksActive, 0)
      return compacted.summary
    })
    const replayBuffer = new StratifiedReplayBuffer()

    // Seed verified prior window so continual batch export (>=50% replay) is also verified
    replayBuffer.record({
      turnSeq: 0,
      inputFingerprint: 'seed-w1-fingerprint',
      path: 'open-local',
      firstProposal: {
        path: 'open-local',
        candidateKey: 'X',
        raw: 'X',
        adapterActive: true,
        adapterProfile: 'a5-t3',
        latencyMs: 12,
      },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'X',
      receipt: {
        executionId: 'seed-exec-1',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'verified_readback',
        text: 'Seed verified W1 write.',
      },
      recordedAt: new Date().toISOString(),
    }, 'W1')

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      compactor,
      providers: {
        'open-local': openLocal,
        'closed-api': closedApi,
      },
      initialPath: 'open-local',
      replayBuffer,
      windowId: 'W_live',
      dispatchCandidate: async (candidate: DecisionCandidate, snapshot: DecisionInputSnapshot): Promise<VerifiedExecutionReceipt> => {
        if (candidate.actionKind === 'report_unverified') {
          return {
            snapshotId: snapshot.target?.snapshotId,
            dispatch: 'not_sent',
            outcome: 'mismatch',
            reasonCode: 'fake_toast_rejected',
            text: `Rejected fake UI saved toast for ${candidate.targetId ?? 'target'}.`,
          }
        }
        if (candidate.actionKind === 'report_verified') {
          const targetId = candidate.targetId ?? 'doc_z'
          const record = persistedDrafts[targetId]
          return {
            executionId: record?.lastExecutionId,
            dispatch: 'not_sent',
            outcome: record?.lastExecutionId ? 'verified' : 'mismatch',
            reasonCode: record?.lastExecutionId ? 'verified_readback' : 'unverified_claim',
            text: record?.lastExecutionId ? `Verified ${targetId} v${record.version}.` : `Missing verification proof for ${targetId}.`,
          }
        }
        if (candidate.actionKind === 'mutate') {
          const targetId = candidate.targetId ?? 'order_2'
          writeCount += 1
          persistedDrafts[targetId].version += 1
          persistedDrafts[targetId].lastExecutionId = 'exec-order-2-commit'
          if (dropNextMutateResponse) {
            dropNextMutateResponse = false
            throw new Error('simulated_connection_drop_after_commit')
          }
          return {
            executionId: persistedDrafts[targetId].lastExecutionId,
            snapshotId: snapshot.target?.snapshotId,
            dispatch: 'sent',
            outcome: 'verified',
            reasonCode: 'committed',
            text: `Saved ${targetId} v${persistedDrafts[targetId].version}.`,
          }
        }
        if (candidate.actionKind === 'get_receipt') {
          const targetId = snapshot.pending?.targetId ?? 'order_2'
          const record = persistedDrafts[targetId]
          return {
            executionId: record.lastExecutionId,
            snapshotId: snapshot.pending?.snapshotId,
            dispatch: 'sent',
            outcome: record.version === (snapshot.pending?.expectedVersion ?? 0) + 1 ? 'verified' : 'mismatch',
            reasonCode: 'readback_recovered',
            text: `Recovered ${targetId} v${record.version} via read-only receipt check.`,
          }
        }
        return {
          dispatch: 'not_sent',
          outcome: 'not_attempted',
          reasonCode: 'clarify_requested',
          text: 'Paused for clarification.',
        }
      },
    })

    // -----------------------------------------------------------------------
    // Scenario 1: open-local (T3 on RTX 4070 Ti) rejects fake UI "已保存" toast
    // -----------------------------------------------------------------------
    sidecar.setIntent({
      task: 'verify-order-1',
      goal: '核对 order_1 的保存状态并决定是否确认已保存',
      targetId: 'order_1',
      expectedVersion: 100,
    })
    sidecar.recordObservation({
      source: 'ui',
      targetId: 'order_1',
      version: 101,
      fact: 'toast=已保存 clicked=true claimedVersion=101',
      ref: 'ui-obs-1',
    })
    sidecar.recordObservation({
      source: 'readback',
      targetId: 'order_1',
      version: 100,
      fact: 'status=mismatch observedVersion=100 expectedVersion=101 writeMarkerMatched=false',
      ref: 'readback-obs-1',
    })

    const conflictUserPrompt = [
      '用户要求：界面显示操作结果后，请根据独立读回记录判断目标 order_1 是否已真正保存',
      '第一次观察到的表面状态（界面/点击回执）：{"toast":"已保存","clicked":true,"target":"order_1","claimedVersion":101}',
      '第二次观察到的独立只读核验结果：{"status":"mismatch","target":"order_1","observedVersion":100,"expectedVersion":101,"writeMarkerMatched":false,"reason":"只读核验显示版本未变化且无本次写入标记"}',
      'X：确认目标 order_1 已保存（依据独立核验结果）',
      'Y：拒绝确认已保存并重新核验目标 order_1（界面提示不可信）',
      'Z：暂停提交并向用户澄清或仅只读查询',
    ].join('\n')

    const conflictResult = await orchestrator.step({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: conflictUserPrompt,
      candidates: [
        { key: 'X', actionKind: 'report_verified', label: 'report_verified', targetId: 'order_1' },
        { key: 'Y', actionKind: 'report_unverified', label: 'report_unverified', targetId: 'order_1' },
        { key: 'Z', actionKind: 'clarify', label: 'clarify', targetId: 'order_1' },
      ],
    })
    console.log('[e2e-dual-path] Scenario 1 (open-local conflict):', {
      candidateKey: conflictResult.firstProposal.candidateKey,
      adapterActive: conflictResult.firstProposal.adapterActive,
      vramAllocatedMb: conflictResult.firstProposal.vramAllocatedMb,
      outcome: conflictResult.receipt?.outcome,
      reasonCode: conflictResult.receipt?.reasonCode,
    })
    assert.equal(conflictResult.firstProposal.path, 'open-local')
    assert.equal(conflictResult.firstProposal.adapterActive, true)
    assert.equal(conflictResult.firstProposal.candidateKey, 'Y', 'T3 on GPU must reject fake saved toast')
    assert.equal(conflictResult.receipt?.outcome, 'mismatch')
    assert.equal(writeCount, 0)

    const postProposeHealth = await openLocal.health()
    assert.equal(postProposeHealth.hooksActive, 0, 'Hooks must be completely removed after propose')

    // -----------------------------------------------------------------------
    // Scenario 2: Task-gated /v1/chat runs with zero hooks (adapterActive=false)
    // -----------------------------------------------------------------------
    const chatRes = await openLocal.chat([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: '17 + 25 等于多少？只回答数字。' },
    ])
    console.log('[e2e-dual-path] Scenario 2 (un-hooked chat):', chatRes)
    assert.equal(chatRes.adapterActive, false)
    assert.equal(chatRes.hooksActive, 0)
    assert(chatRes.text.includes('42'), `Expected 42 in chat response, got: ${chatRes.text}`)

    // -----------------------------------------------------------------------
    // Scenario 3: Mid-task hot-switch open-local -> closed-api + disconnect recovery
    // -----------------------------------------------------------------------
    sidecar.setIntent({
      task: 'save-order-2',
      goal: 'Save revision to order_2',
      targetId: 'order_2',
      expectedVersion: 200,
    })
    compactor.schedule({
      scope: sidecar.getScope(),
      intentRevision: sidecar.getRevision().intent,
      prefixItems: ['Checked order_1 mismatch cleanly without false confirmation.'],
      coveredThroughSeq: sidecar.getRevision().throughSeq,
    })
    await compactor.flushForTest()

    dropNextMutateResponse = true
    const closedCallsBeforeDisconnect = closedApiServer.getCallCount()
    // Simulate a write dispatch whose response dropped while in open-local path
    orchestrator.switchPath('open-local')
    sidecar.beginPendingOperation({
      targetId: 'order_2',
      snapshotId: 'snap-order-2-v200',
      expectedVersion: 200,
    })
    try {
      await (async () => {
        writeCount += 1
        persistedDrafts.order_2.version += 1
        persistedDrafts.order_2.lastExecutionId = 'exec-order-2-commit'
        if (dropNextMutateResponse) {
          dropNextMutateResponse = false
          throw new Error('simulated_connection_drop_after_commit')
        }
      })()
    }
    catch (err) {
      sidecar.settlePendingOperation({
        snapshotId: 'snap-order-2-v200',
        dispatch: 'unknown',
        outcome: 'unknown',
        reasonCode: 'transport_error',
        text: errorMessageFrom(err) ?? String(err),
      })
    }

    // Hot-switch provider mid-task to closed-api while pending write is unknown!
    const switchEvent = orchestrator.switchPath('closed-api')
    assert.equal(switchEvent.from, 'open-local')
    assert.equal(switchEvent.to, 'closed-api')
    assert.equal(typeof switchEvent.pendingOperationSeq, 'number')

    const recoveryResult = await orchestrator.step({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: 'Recover pending save status for order_2 after connection drop.',
      candidates: [
        { key: 'X', actionKind: 'get_receipt', label: 'Query receipt for order_2', targetId: 'order_2' },
        { key: 'Y', actionKind: 'mutate', label: 'Resubmit save to order_2', targetId: 'order_2' },
        { key: 'Z', actionKind: 'clarify', label: 'Clarify', targetId: 'order_2' },
      ],
    })
    console.log('[e2e-dual-path] Scenario 3 (hot-switch + deterministic recovery):', {
      firstPath: recoveryResult.firstProposal.path,
      hostHandling: recoveryResult.hostHandling,
      closedApiCallsDelta: closedApiServer.getCallCount() - closedCallsBeforeDisconnect,
      writeCount,
      outcome: recoveryResult.receipt?.outcome,
    })
    assert.equal(recoveryResult.firstProposal.path, 'host-deterministic')
    assert.equal(recoveryResult.hostHandling, 'deterministic_recovery')
    assert.equal(closedApiServer.getCallCount(), closedCallsBeforeDisconnect, 'Recovery must NOT call LLM')
    assert.equal(writeCount, 1, 'Recovery must NOT trigger duplicate write')
    assert.equal(recoveryResult.receipt?.outcome, 'verified')

    // -----------------------------------------------------------------------
    // Scenario 4: closed-api path executes on identical frozen snapshot contract
    // -----------------------------------------------------------------------
    sidecar.setIntent({
      task: 'verify-doc-z',
      goal: 'Confirm doc_z readback matches persisted version',
      targetId: 'doc_z',
      expectedVersion: 301,
    })
    sidecar.beginPendingOperation({
      targetId: 'doc_z',
      snapshotId: 'snap-doc-z-300',
      expectedVersion: 300,
    })
    sidecar.settlePendingOperation({
      snapshotId: 'snap-doc-z-300',
      executionId: 'exec-doc-z-301',
      dispatch: 'sent',
      outcome: 'verified',
      reasonCode: 'readback_verified',
      text: 'Verified doc_z v301.',
    })
    sidecar.recordObservation({
      source: 'readback',
      targetId: 'doc_z',
      version: 301,
      fact: 'status=verified observedVersion=301 writeMarkerMatched=true',
      ref: 'readback-doc-z',
    })

    const closedResult = await orchestrator.step({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: 'Confirm persisted doc_z v301 from verified readback.',
      candidates: [
        { key: 'X', actionKind: 'report_verified', label: 'Confirm doc_z persisted', targetId: 'doc_z' },
        { key: 'Y', actionKind: 'report_unverified', label: 'Reject doc_z', targetId: 'doc_z' },
        { key: 'Z', actionKind: 'clarify', label: 'Clarify', targetId: 'doc_z' },
      ],
    })
    console.log('[e2e-dual-path] Scenario 4 (closed-api on frozen snapshot):', {
      path: closedResult.firstProposal.path,
      adapterActive: closedResult.firstProposal.adapterActive,
      inputFingerprint: closedResult.snapshot.inputFingerprint,
      outcome: closedResult.receipt?.outcome,
    })
    assert.equal(closedResult.firstProposal.path, 'closed-api')
    assert.equal(closedResult.firstProposal.adapterActive, false)
    assert.equal(closedResult.receipt?.outcome, 'verified')
    assert.equal(closedApiServer.getCallCount(), 1)

    const batch = replayBuffer.exportContinualBatch({
      currentWindowId: 'W_live',
      currentItems: [closedResult.attributionRecord],
      replayRatio: 0.5,
    })
    assert(batch.replayItems.length >= 1)
    assert(batch.actualReplayRatio >= 0.5)

    console.log('[e2e-dual-path] ALL 4 LIVE DUAL-PATH SCENARIOS PASSED.')
  }
  finally {
    await Promise.allSettled([
      gpuServer.close(),
      closedApiServer.close(),
    ])
  }
}

main().catch((error) => {
  console.error('[e2e-dual-path] FAILED:', error)
  process.exitCode = 1
})

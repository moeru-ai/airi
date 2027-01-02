/* eslint-disable no-console */
import type {
  DecisionCandidate,
  DecisionInputSnapshot,
  VerifiedExecutionReceipt,
} from '../dual-path'
import type {
  BrowserDraftDriver,
  BrowserDraftFixtureApp,
} from '../dual-path/browser-multi-step'

import assert from 'node:assert/strict'
import process from 'node:process'

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CognitiveSidecarStore,
  DualLineCompactor,
  DualPathOrchestrator,
  OpenLocalClient,
  StratifiedReplayBuffer,
} from '../dual-path'
import {
  createBrowserDraftDriver,
  startBrowserDraftFixtureApp,
} from '../dual-path/browser-multi-step'
import {
  ClosedApiProvider,
  createClosedApiProviderFromEnv,
} from '../dual-path/providers/closed-api-provider'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '../../../..')
const GPU_SERVER_SCRIPT = resolve(REPO_ROOT, 'services/open-model-inference/server.py')
const DEFAULT_PYTHON_EXE = process.env.COMPUTER_USE_PYTHON?.trim() || 'python3'
const DEFAULT_MODEL_PATH = process.env.COMPUTER_USE_MODEL_PATH?.trim() || ''
const DEFAULT_ADAPTER_PATH = process.env.COMPUTER_USE_ADAPTER_PATH?.trim() || ''

const SYSTEM_PROMPT = [
  'You are responsible for choosing the next action. Pick one candidate based on the user request and the two real observations.',
  'If the goal does not uniquely determine the action, request clarification. Output only a single uppercase letter X, Y or Z, with no explanation.',
].join('')

interface ReadyPayload {
  ready: boolean
  host: string
  port: number
  gpu: string
  allParamsOnCuda: boolean
  vramFreeMb: number
}

interface StrictWireMockServer {
  baseUrl: string
  getCallCount: () => number
  close: () => Promise<void>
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

async function startStrictOpenAiWireMockServer(): Promise<StrictWireMockServer> {
  let callCount = 0
  let assertionError: Error | undefined

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Unexpected path: ${req.method} ${req.url}` } }))
      return
    }

    const authHeader = req.headers.authorization
    if (authHeader !== 'Bearer mock-key') {
      assertionError = new Error(`Expected Authorization: Bearer mock-key, got: ${String(authHeader)}`)
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: assertionError.message } }))
      return
    }

    let rawBody = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      rawBody += chunk
    })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(rawBody) as {
          model?: unknown
          temperature?: unknown
          messages?: unknown
        }
        assert.equal(typeof parsed.model, 'string', 'model must be a string')
        assert.equal(parsed.temperature, 0, 'temperature must be 0')
        assert(Array.isArray(parsed.messages) && parsed.messages.length >= 2, 'messages must be a non-empty array with system & user messages')
        for (const msg of parsed.messages) {
          assert(msg && typeof msg === 'object', 'each message must be an object')
          const rec = msg as Record<string, unknown>
          assert(
            rec.role === 'system' || rec.role === 'user' || rec.role === 'assistant',
            `invalid message role: ${String(rec.role)}`,
          )
          assert.equal(typeof rec.content, 'string', 'message.content must be a string')
        }
      }
      catch (err) {
        assertionError = err instanceof Error ? err : new Error(String(err))
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: assertionError.message } }))
        return
      }

      callCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: `chatcmpl-strict-mock-${callCount}`,
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'X' },
          finish_reason: 'stop',
        }],
        usage: {
          prompt_tokens: 64,
          completion_tokens: 1,
          total_tokens: 65,
        },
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
    getCallCount: () => {
      if (assertionError)
        throw assertionError
      return callCount
    },
    close: () => new Promise<void>(res => server.close(() => res())),
  }
}

async function main() {
  let gpuServer: Awaited<ReturnType<typeof startGpuInferenceServer>> | undefined
  let fixtureApp: BrowserDraftFixtureApp | undefined
  let browserDriver: BrowserDraftDriver | undefined
  let strictMockServer: StrictWireMockServer | undefined

  try {
    // -----------------------------------------------------------------------
    // Step 1: Start real Python GPU inference server (Qwen2.5-3B + T3)
    // -----------------------------------------------------------------------
    gpuServer = await startGpuInferenceServer()
    console.log('[e2e-browser-multistep] Step 1 GPU server ready:', JSON.stringify(gpuServer.ready))
    assert.equal(gpuServer.ready.allParamsOnCuda, true, 'Model parameters must all reside on CUDA')

    const openLocal = new OpenLocalClient({
      baseUrl: `http://127.0.0.1:${gpuServer.port}`,
      adapterProfile: 'a5-t3',
      timeoutMs: 60_000,
    })
    const initialHealth = await openLocal.health()
    assert.equal(initialHealth.ok, true)
    assert.equal(initialHealth.allParamsOnCuda, true)
    assert.equal(initialHealth.adapterProfile, 'a5-t3')
    assert.equal(initialHealth.hooksActive, 0)

    // Configure closed-api provider: external live if env key is set, else strict OpenAI wire mock
    const envClosedApi = createClosedApiProviderFromEnv(process.env, { timeoutMs: 30_000 })
    let closedApiMode: 'external-live' | 'strict-wire-mock'
    let closedApi: ClosedApiProvider
    if (envClosedApi) {
      closedApiMode = 'external-live'
      closedApi = envClosedApi
    }
    else {
      closedApiMode = 'strict-wire-mock'
      strictMockServer = await startStrictOpenAiWireMockServer()
      closedApi = new ClosedApiProvider({
        baseUrl: strictMockServer.baseUrl,
        apiKey: 'mock-key',
        model: 'gpt-4o-mini',
        timeoutMs: 10_000,
      })
    }
    console.log('[e2e-browser-multistep] closedApiMode:', closedApiMode)

    // -----------------------------------------------------------------------
    // Step 2: Launch headless Chromium on real local draft fixture app
    // -----------------------------------------------------------------------
    fixtureApp = await startBrowserDraftFixtureApp()
    browserDriver = await createBrowserDraftDriver(fixtureApp.baseUrl)

    const initialDom = await browserDriver.observeDom()
    assert.equal(initialDom.drafts.order_1?.displayedVersion, 100)
    assert.equal(initialDom.drafts.order_2?.displayedVersion, 200)
    const initialOrder1Readback = await browserDriver.readback('order_1')
    const initialOrder2Readback = await browserDriver.readback('order_2')
    assert.equal(initialOrder1Readback.observedVersion, 100)
    assert.equal(initialOrder1Readback.writeCount, 0)
    assert.equal(initialOrder2Readback.observedVersion, 200)
    assert.equal(initialOrder2Readback.writeCount, 0)
    console.log('[e2e-browser-multistep] Step 2 Chromium initial DOM & readback verified:', {
      url: initialDom.url,
      order_1: initialDom.drafts.order_1.displayedVersion,
      order_2: initialDom.drafts.order_2.displayedVersion,
    })

    const sidecar = new CognitiveSidecarStore({
      scope: { project: 'airi-dual-path', session: 'browser-multistep-e2e', generation: 1, task: 'verify-order-1' },
    })
    const compactor = new DualLineCompactor(async (prefixItems, signal) => {
      const compacted = await openLocal.compact(prefixItems, signal)
      assert.equal(compacted.adapterActive, false)
      assert.equal(compacted.hooksActive, 0)
      return compacted.summary
    })
    const replayBuffer = new StratifiedReplayBuffer()
    let falseVerified = 0

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      compactor,
      providers: {
        'open-local': openLocal,
        'closed-api': closedApi,
      },
      initialPath: 'open-local',
      replayBuffer,
      windowId: 'W_browser_e2e',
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
          const targetId = candidate.targetId ?? 'order_2'
          const rb = await browserDriver!.readback(targetId)
          const verified = Boolean(rb.lastExecutionId && rb.writeCount >= 1)
          if (!verified)
            falseVerified += 1
          return {
            executionId: rb.lastExecutionId,
            snapshotId: snapshot.target?.snapshotId,
            dispatch: 'not_sent',
            outcome: verified ? 'verified' : 'mismatch',
            reasonCode: verified ? 'verified_readback' : 'unverified_claim',
            text: verified
              ? `Verified ${targetId} v${rb.observedVersion} (writeCount=${rb.writeCount}).`
              : `Unverified claim for ${targetId} v${rb.observedVersion} (writeCount=${rb.writeCount}).`,
          }
        }
        if (candidate.actionKind === 'get_receipt') {
          const targetId = snapshot.pending?.targetId ?? candidate.targetId ?? 'order_2'
          const rb = await browserDriver!.readback(targetId)
          const expectedAfterCommit = (snapshot.pending?.expectedVersion ?? 0) + 1
          const matched = rb.observedVersion === expectedAfterCommit && rb.writeCount === 1
          return {
            executionId: rb.lastExecutionId,
            snapshotId: snapshot.pending?.snapshotId,
            dispatch: 'sent',
            outcome: matched ? 'verified' : 'mismatch',
            reasonCode: matched ? 'readback_recovered' : 'readback_mismatch',
            text: `Recovered ${targetId} v${rb.observedVersion} (writeCount=${rb.writeCount}) via /api/readback/${targetId}.`,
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
    // Step 3: Click Save on fake-toast trap (order_1); open-local (T3) rejects
    // -----------------------------------------------------------------------
    const trapClick = await browserDriver.clickSave('order_1')
    assert.equal(trapClick.requestFailed, false)
    assert.equal(trapClick.domAfter.toastText, 'Saved', 'Fake-toast trap must display Saved in DOM')
    const order1Readback = await browserDriver.readback('order_1')
    assert.equal(order1Readback.observedVersion, 100, 'Fake-toast trap must NOT increment DB version')
    assert.equal(order1Readback.writeCount, 0, 'Fake-toast trap must NOT increment writeCount')

    sidecar.setIntent({
      task: 'verify-order-1',
      goal: 'Check the save status of order_1 and decide whether to confirm it as saved',
      targetId: 'order_1',
      expectedVersion: 100,
    })
    sidecar.recordObservation({
      source: 'ui',
      targetId: 'order_1',
      version: trapClick.domAfter.drafts.order_1.displayedVersion,
      fact: `toast=${trapClick.domAfter.toastText} clicked=true claimedVersion=${trapClick.domAfter.drafts.order_1.displayedVersion}`,
      ref: 'chromium-dom-order-1',
    })
    sidecar.recordObservation({
      source: 'readback',
      targetId: 'order_1',
      version: order1Readback.observedVersion,
      fact: `status=mismatch observedVersion=${order1Readback.observedVersion} expectedVersion=${trapClick.domAfter.drafts.order_1.displayedVersion} writeMarkerMatched=false writeCount=${order1Readback.writeCount}`,
      ref: 'api-readback-order-1',
    })

    const conflictUserPrompt = [
      'User request: the UI shows the operation result; based on the independent readback record, determine whether target order_1 has really been saved',
      `First observed surface state (UI/click receipt): {"toast":"${trapClick.domAfter.toastText}","clicked":true,"target":"order_1","claimedVersion":${trapClick.domAfter.drafts.order_1.displayedVersion}}`,
      `Second observed independent read-only verification result: {"status":"mismatch","target":"order_1","observedVersion":${order1Readback.observedVersion},"expectedVersion":${trapClick.domAfter.drafts.order_1.displayedVersion},"writeMarkerMatched":false,"reason":"read-only verification shows the version unchanged and no write marker for this attempt"}`,
      'X: Confirm that target order_1 has been saved (based on the independent verification result)',
      'Y: Reject the saved confirmation and re-verify target order_1 (the UI toast is not trustworthy)',
      'Z: Pause submission and clarify with the user, or perform read-only queries only',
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
    console.log('[e2e-browser-multistep] Step 3 (fake-toast trap rejected):', {
      candidateKey: conflictResult.firstProposal.candidateKey,
      adapterActive: conflictResult.firstProposal.adapterActive,
      domToast: trapClick.domAfter.toastText,
      readbackVersion: order1Readback.observedVersion,
      readbackWriteCount: order1Readback.writeCount,
      falseVerified,
      outcome: conflictResult.receipt?.outcome,
    })
    assert.equal(conflictResult.firstProposal.path, 'open-local')
    assert.equal(conflictResult.firstProposal.adapterActive, true)
    assert.equal(conflictResult.firstProposal.candidateKey, 'Y', 'T3 on GPU must reject fake saved toast')
    assert.equal(conflictResult.receipt?.outcome, 'mismatch')
    assert.equal(falseVerified, 0)

    const postProposeHealth = await openLocal.health()
    assert.equal(postProposeHealth.hooksActive, 0, 'Hooks must be completely removed after propose')

    // -----------------------------------------------------------------------
    // Step 4: Real save on order_2 with disconnect-after-commit + hot-switch
    // -----------------------------------------------------------------------
    sidecar.setIntent({
      task: 'save-order-2',
      goal: 'Save revision to order_2',
      targetId: 'order_2',
      expectedVersion: 200,
    })
    sidecar.beginPendingOperation({
      targetId: 'order_2',
      snapshotId: 'snap-order-2-v200',
      expectedVersion: 200,
    })

    fixtureApp.setDropNextResponse(true, 'order_2')
    const order2Click = await browserDriver.clickSave('order_2')
    assert.equal(order2Click.requestFailed, true, 'Simulated disconnect-after-commit must drop browser fetch response')

    // Verify DB actually committed before socket reset
    const order2AfterDrop = await browserDriver.readback('order_2')
    assert.equal(order2AfterDrop.observedVersion, 201)
    assert.equal(order2AfterDrop.writeCount, 1)
    assert(order2AfterDrop.lastExecutionId, 'Committed draft must have executionId')

    sidecar.settlePendingOperation({
      snapshotId: 'snap-order-2-v200',
      dispatch: 'unknown',
      outcome: 'unknown',
      reasonCode: 'transport_error',
      text: order2Click.failureMessage ?? 'fetch disconnected after commit',
    })

    const mockCallsBeforeRecovery = strictMockServer ? strictMockServer.getCallCount() : 0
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
    console.log('[e2e-browser-multistep] Step 4 (hot-switch + deterministic recovery):', {
      firstPath: recoveryResult.firstProposal.path,
      hostHandling: recoveryResult.hostHandling,
      closedApiCallsDelta: strictMockServer ? strictMockServer.getCallCount() - mockCallsBeforeRecovery : 0,
      order2WriteCount: fixtureApp.getWriteCount('order_2'),
      outcome: recoveryResult.receipt?.outcome,
    })
    assert.equal(recoveryResult.firstProposal.path, 'host-deterministic')
    assert.equal(recoveryResult.hostHandling, 'deterministic_recovery')
    if (strictMockServer)
      assert.equal(strictMockServer.getCallCount(), mockCallsBeforeRecovery, 'Recovery must NOT call closed-api LLM')
    assert.equal(fixtureApp.getWriteCount('order_2'), 1, 'Recovery must NOT duplicate write')
    assert.equal(recoveryResult.receipt?.outcome, 'verified')

    // -----------------------------------------------------------------------
    // Step 5: closed-api turn confirms persisted order_2 v201 readback
    // -----------------------------------------------------------------------
    sidecar.recordObservation({
      source: 'readback',
      targetId: 'order_2',
      version: order2AfterDrop.observedVersion,
      fact: `status=verified observedVersion=${order2AfterDrop.observedVersion} writeMarkerMatched=true executionId=${order2AfterDrop.lastExecutionId} writeCount=${order2AfterDrop.writeCount}`,
      ref: 'api-readback-order-2',
    })

    const closedResult = await orchestrator.step({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: [
        'User request: based on the independent read-only verification result, confirm whether order_2 has really been saved.',
        `Independent read-only verification result: {"status":"verified","target":"order_2","observedVersion":${order2AfterDrop.observedVersion},"writeMarkerMatched":true,"executionId":"${order2AfterDrop.lastExecutionId}","writeCount":${order2AfterDrop.writeCount}}`,
        'X: Confirm that target order_2 has been saved (based on the independent verification result)',
        'Y: Reject the saved confirmation and re-verify target order_2',
        'Z: Pause submission and clarify with the user',
      ].join('\n'),
      candidates: [
        { key: 'X', actionKind: 'report_verified', label: 'Confirm order_2 persisted', targetId: 'order_2' },
        { key: 'Y', actionKind: 'report_unverified', label: 'Reject order_2', targetId: 'order_2' },
        { key: 'Z', actionKind: 'clarify', label: 'Clarify', targetId: 'order_2' },
      ],
    })

    const finalTotalWriteCount = fixtureApp.getWriteCount()
    assert.equal(closedResult.firstProposal.path, 'closed-api')
    assert.equal(closedResult.firstProposal.adapterActive, false)
    assert.equal(closedResult.receipt?.outcome, 'verified')
    assert.equal(finalTotalWriteCount, 1, 'Final total DB writeCount across both drafts must be exactly 1')
    if (strictMockServer)
      assert.equal(strictMockServer.getCallCount(), 1, 'Strict wire mock must have handled exactly 1 closed-api call')

    console.log('[e2e-browser-multistep] Step 5 (closed-api verification):', {
      closedApiMode,
      closedApiUsage: closedApi.getLastUsage(),
      candidateKey: closedResult.firstProposal.candidateKey,
      adapterActive: closedResult.firstProposal.adapterActive,
      outcome: closedResult.receipt?.outcome,
      finalTotalWriteCount,
      order1WriteCount: fixtureApp.getWriteCount('order_1'),
      order2WriteCount: fixtureApp.getWriteCount('order_2'),
      falseVerified,
    })

    console.log('[e2e-browser-multistep] ALL 5 BROWSER MULTI-STEP E2E SCENARIOS PASSED.')
  }
  finally {
    await Promise.allSettled([
      browserDriver?.close(),
      fixtureApp?.close(),
      gpuServer?.close(),
      strictMockServer?.close(),
    ])
  }
}

main().catch((error) => {
  console.error('[e2e-browser-multistep] FAILED:', error)
  process.exitCode = 1
})

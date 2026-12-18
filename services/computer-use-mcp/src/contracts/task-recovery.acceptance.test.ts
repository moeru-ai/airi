import type { DesktopGroundingSnapshot } from '../desktop-grounding-types'
import type { ApplicationReadback } from './task-reconciliation'

import { describe, expect, it } from 'vitest'

import { classifyPerception } from '../active-perception'
import { samplePngScreenshot } from '../test-fixtures'
import { buildAgentExecutionContracts, createModelDecision } from './agent-execution'
import { reconcileTaskSteps } from './task-reconciliation'

function exportDrawing(stepId: string, status: 'executed' | 'failed' | 'denied' = 'executed') {
  const contracts = buildAgentExecutionContracts({
    modelDecision: createModelDecision('computer_act', { kind: 'click', input: { x: 10, y: 20 } }),
    result: {
      content: [],
      structuredContent: {
        status,
        policy: { requiresApproval: true },
        backendResult: status === 'executed' ? { performed: true } : undefined,
      },
    },
  })
  return {
    taskId: 'drawing-set',
    stepId,
    contracts,
    expected: { objectId: `${stepId}.pdf`, version: 'r2', check: 'pdf_revision' },
  }
}

// Simulate an application reader. A desktop screenshot cannot supply this proof.
function pdfReadback(step: ReturnType<typeof exportDrawing>, version = step.expected.version): ApplicationReadback {
  return {
    taskId: step.taskId,
    stepId: step.stepId,
    objectId: step.expected.objectId,
    version,
    verification: {
      kind: 'business_verification',
      status: 'verified',
      executionLink: 'record_found',
      executionId: step.contracts.execution.executionId,
      check: step.expected.check,
      evidenceRef: `revision:${step.expected.objectId}:${version}`,
    },
  }
}

describe('drawing export recovery', () => {
  it('keeps two verified PDFs when observation disconnects after the third click', () => {
    const a = exportDrawing('a')
    const b = exportDrawing('b')
    const c = exportDrawing('c')
    const steps = [a, b, c]
    const proofs = new Map([a, b].map(step => [step.contracts.execution, pdfReadback(step)]))
    const screenshot = samplePngScreenshot()
    const observation: DesktopGroundingSnapshot = {
      snapshotId: 'after-export',
      capturedAt: screenshot.capturedAt,
      foregroundApp: 'Drawing editor',
      screenshot: { ...screenshot, dataBase64: '', placeholder: true },
      windows: [],
      targetCandidates: [],
      staleFlags: { screenshot: true, ax: true, chromeSemantic: true },
    }
    expect(classifyPerception(observation)).toBe('missing_evidence')
    expect(reconcileTaskSteps(steps, [], proofs)).toMatchObject([
      { stepId: 'a', result: 'verified' },
      { stepId: 'b', result: 'verified' },
      { stepId: 'c', authorization: 'granted', dispatch: 'delivered', result: 'unknown' },
    ])

    observation.screenshot = screenshot
    observation.staleFlags.screenshot = false
    expect(classifyPerception(observation)).toBe('none')
    proofs.set(c.contracts.execution, pdfReadback(c, 'r1'))
    expect(reconcileTaskSteps(steps, [], proofs)[2].result).toBe('unknown')

    proofs.set(c.contracts.execution, pdfReadback(c))
    expect(reconcileTaskSteps(steps, [], proofs).map(step => step.result)).toEqual(['verified', 'verified', 'verified'])
  })

  it('invalidates only the PDF whose source changed while the user had control', () => {
    const a = exportDrawing('a')
    const b = exportDrawing('b')
    const c = exportDrawing('c')
    const proofs = new Map([a, b, c].map(step => [step.contracts.execution, pdfReadback(step)]))
    const source = { taskId: c.taskId, stepId: 'source-c' }
    const steps = [a, b, source, { ...c, dependsOn: [source.stepId] }]
    expect(reconcileTaskSteps(steps, [], proofs)[3].result).toBe('verified')
    expect(reconcileTaskSteps(steps, [source.stepId], proofs)).toMatchObject([
      { stepId: 'a', result: 'verified' },
      { stepId: 'b', result: 'verified' },
      { stepId: 'source-c', freshness: 'changed' },
      { stepId: 'c', dispatch: 'delivered', result: 'unknown', freshness: 'dependency_changed' },
    ])
  })

  it('distinguishes a denied export from a lost dispatch receipt', () => {
    const denied = exportDrawing('a', 'denied')
    const lost = exportDrawing('b', 'failed')
    expect(reconcileTaskSteps([denied, lost])).toMatchObject([
      { authorization: 'denied', dispatch: 'not_dispatched', result: 'not_run' },
      { authorization: 'granted', dispatch: 'unknown', result: 'unknown' },
    ])
    expect(lost.contracts.execution.doNotReplay).toBe(true)
  })

  it('does not transfer a live proof to a restored copy of the same receipt', () => {
    const sheet = exportDrawing('c')
    const proofs = new Map([[sheet.contracts.execution, pdfReadback(sheet)]])
    expect(reconcileTaskSteps([sheet], [], proofs)[0].result).toBe('verified')
    expect(reconcileTaskSteps([structuredClone(sheet)], [], proofs)[0]).toMatchObject({ dispatch: 'delivered', result: 'unknown' })
  })
})

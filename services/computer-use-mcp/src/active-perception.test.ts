import type { DesktopGroundingSnapshot, DesktopTargetCandidate } from './desktop-grounding-types'

import { describe, expect, it } from 'vitest'

import { classifyPerception } from './active-perception'
import { formatGroundingForAgent } from './desktop-grounding'
import { samplePngScreenshot } from './test-fixtures'

function target(index: number, overrides?: Partial<DesktopTargetCandidate>): DesktopTargetCandidate {
  return {
    id: `t_${index}`,
    source: 'chrome_dom',
    appName: 'Google Chrome',
    role: 'button',
    label: 'Save',
    bounds: { x: index * 50, y: 0, width: 40, height: 20 },
    confidence: 0.8,
    interactable: true,
    ...overrides,
  }
}

function observe(...targets: DesktopTargetCandidate[]): DesktopGroundingSnapshot {
  const screenshot = samplePngScreenshot()
  return {
    snapshotId: 'dg_1',
    capturedAt: screenshot.capturedAt,
    foregroundApp: 'Google Chrome',
    windows: [],
    screenshot,
    targetCandidates: targets,
    staleFlags: { screenshot: false, chromeSemantic: false, ax: true },
  }
}

describe('observation advice', () => {
  it('leaves a fresh target unchanged even if another channel is unavailable', () => {
    const snapshot = observe(target(0))
    expect(classifyPerception(snapshot)).toBe('none')
    expect(formatGroundingForAgent(snapshot)).toBe([
      '[Desktop Observe] Google Chrome',
      `  Snapshot: dg_1 at ${snapshot.capturedAt}`,
      '  \u26A0 Stale: AX tree',
      '  Windows: 0',
      '  Targets (1):',
      '    [t_0] chrome_dom button "Save" @(0,0 40x20) conf=0.80',
    ].join('\n'))
  })

  it('does not require semantic candidates for a screenshot-only observation', () => {
    const snapshot = observe()
    snapshot.staleFlags.chromeSemantic = true
    expect(classifyPerception(snapshot)).toBe('none')
    expect(formatGroundingForAgent(snapshot, { windowsUnavailable: true })).not.toContain('Hint:')
  })

  it('does not ask for another capture when a fresh semantic target remains', () => {
    const snapshot = observe(target(0))
    snapshot.screenshot.placeholder = true
    snapshot.staleFlags.screenshot = true
    expect(classifyPerception(snapshot)).toBe('none')
  })

  it('suggests one read-only observation when no fresh location evidence remains', () => {
    const snapshot = observe()
    snapshot.screenshot.dataBase64 = ''
    expect(classifyPerception(snapshot)).toBe('missing_evidence')
    expect(formatGroundingForAgent(snapshot)).toContain('request one new computer_observe')
  })

  it('does not use placeholder pixels or a disabled control as fresh evidence', () => {
    const snapshot = observe(target(0, { interactable: false, enabled: false }))
    snapshot.screenshot.placeholder = true
    snapshot.staleFlags.screenshot = true
    expect(classifyPerception(snapshot)).toBe('missing_evidence')
  })

  it('treats a stale image without targets as missing location evidence', () => {
    const snapshot = observe()
    snapshot.staleFlags.screenshot = true
    expect(classifyPerception(snapshot)).toBe('missing_evidence')
  })

  it('prioritizes a stale candidate source over a duplicate name', () => {
    const snapshot = observe(target(0), target(1))
    snapshot.staleFlags.chromeSemantic = true
    expect(classifyPerception(snapshot)).toBe('stale_target')
    expect(formatGroundingForAgent(snapshot)).toContain('refresh it once with computer_observe')
  })

  it('advises review for separate matching controls without echoing their labels', () => {
    const snapshot = observe(target(0), target(1))
    expect(classifyPerception(snapshot)).toBe('ambiguous_targets')
    const text = formatGroundingForAgent(snapshot)
    expect(text.match(/Hint:/g)).toHaveLength(1)
    expect(text.match(/Save/g)).toHaveLength(2)
    expect(text).toContain('ask which one')
    expect(text).not.toContain('computer_observe')
  })

  it.each([
    { role: 'link' },
    { enabled: false, interactable: false },
    { label: 'Save as' },
    { bounds: target(0).bounds },
  ])('does not ask the user about a false duplicate: %o', (change) => {
    const snapshot = observe(target(0), target(1, change))
    expect(classifyPerception(snapshot)).toBe('none')
  })

  it('ignores evidence outside the displayed list', () => {
    const snapshot = observe(...Array.from({ length: 40 }, (_, index) => target(index, { label: `Item ${index}` })))
    snapshot.targetCandidates.push(target(40, { label: 'Item 0' }), target(41, { source: 'ax', label: 'Hidden' }))
    expect(classifyPerception(snapshot)).toBe('none')
    const text = formatGroundingForAgent(snapshot)
    expect(text).toContain('... and 2 more')
    expect(text).not.toContain('Hidden')
    expect(text).not.toContain('Hint:')
  })
})

import type { DesktopGroundingSnapshot, DesktopTargetCandidate } from './desktop-grounding-types'

import { boundsIoU, isStaleCandidateSource } from './snap-resolver'

// Keep the hint and the target list on the same side of the observation limit.
export const VISIBLE_TARGET_LIMIT = 40

export const perceptionHints = {
  missing_evidence: 'No fresh image or usable target. If you need a location, request one new computer_observe. If still unclear, pause.',
  stale_target: 'Some listed targets are stale. If you need one, refresh it once with computer_observe. Do not rely on stale locations.',
  ambiguous_targets: 'Separate controls share a label and role. Check their context. If the intended control is still unclear, ask which one.',
} as const

/**
 * Report at most one issue with the displayed evidence. A silent result gives
 * no permission to act and says nothing about task completion.
 */
export function classifyPerception(snapshot: DesktopGroundingSnapshot): keyof typeof perceptionHints | 'none' {
  const { screenshot, staleFlags } = snapshot
  const freshPixels = !staleFlags.screenshot && !screenshot.placeholder && Boolean(screenshot.dataBase64)
  const fresh: DesktopTargetCandidate[] = []
  let stale = false

  for (const candidate of snapshot.targetCandidates.slice(0, VISIBLE_TARGET_LIMIT)) {
    if (candidate.source === 'raw' || !candidate.interactable || candidate.enabled === false)
      continue

    // An absent optional channel does not invalidate targets from another source.
    if (isStaleCandidateSource(candidate.source, snapshot) || (candidate.source === 'vision' && !freshPixels)) {
      stale = true
      continue
    }

    const { x, y, width, height } = candidate.bounds
    if (width > 0 && height > 0 && [x, y, width, height].every(Number.isFinite))
      fresh.push(candidate)
  }

  if (!freshPixels && !fresh.length)
    return 'missing_evidence'
  if (stale)
    return 'stale_target'

  // Overlapping labels can describe one control in more than one source.
  for (const [index, target] of fresh.entries()) {
    const label = target.label.trim()
    if (!label || label === target.role)
      continue

    for (let i = 0; i < index; i++) {
      const other = fresh[i]
      if (target.role === other.role && label === other.label.trim() && boundsIoU(target.bounds, other.bounds) === 0)
        return 'ambiguous_targets'
    }
  }

  return 'none'
}

import type { TurboLane } from '../../../../shared/eventa/terminal-approval'
import type { AutoScope } from './auto-policy'

import { randomUUID } from 'node:crypto'

/** The chat and the lane of a note. */
export interface ConsentNote {
  runtimeId: number
  sessionId: string
  lane: TurboLane
}

/**
 * The scope that the latest note of each chat and lane showed, with the token that names it. A grant keeps that scope
 * only with the token of the latest note, so a note that closed without a decision never sets a later grant.
 */
export class ConsentPreviews {
  private readonly latest = new Map<string, { token: string, mode: 'auto' | 'full', scope: AutoScope }>()

  freeze(note: ConsentNote, mode: 'auto' | 'full', scope: AutoScope): string {
    const token = randomUUID()
    this.latest.set(keyOf(note), { token, mode, scope })
    return token
  }

  /** A note gives its scope once. */
  take(note: ConsentNote, mode: 'auto' | 'full', token: string | undefined): AutoScope | undefined {
    const key = keyOf(note)
    const preview = this.latest.get(key)
    if (!preview || token === undefined || preview.token !== token || preview.mode !== mode)
      return undefined
    this.latest.delete(key)
    return preview.scope
  }
}

function keyOf(note: ConsentNote) {
  return `${note.runtimeId}:${note.sessionId}:${note.lane}`
}

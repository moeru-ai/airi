import type { AutoScope } from './auto-policy'

import { randomUUID } from 'node:crypto'

/**
 * The scope that the latest note of each chat and lane showed, with the token that names it. A grant keeps that scope
 * only with the token of the latest note, so a note that closed without a decision never sets a later grant.
 */
export class ConsentPreviews {
  private readonly latest = new Map<string, { token: string, mode: 'auto' | 'full', scope: AutoScope }>()

  /** Keeps the scope of a new note in place of the older note of the same key. Returns its token. */
  freeze(key: string, mode: 'auto' | 'full', scope: AutoScope): string {
    const token = randomUUID()
    this.latest.set(key, { token, mode, scope })
    return token
  }

  /** The scope of the note that the owner agreed to. A note gives its scope once. */
  take(key: string, mode: 'auto' | 'full', token: string | undefined): AutoScope | undefined {
    const preview = this.latest.get(key)
    if (!preview || token === undefined || preview.token !== token || preview.mode !== mode)
      return undefined
    this.latest.delete(key)
    return preview.scope
  }

  drop(key: string) {
    this.latest.delete(key)
  }
}

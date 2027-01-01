import type { AiriCard } from '../../types/airiCard'
import type { DocumentFields } from '../document-sync'

import { joinCardFields, splitCardFields } from '@proj-airi/server-sdk-shared/v2'
import { isEqual } from 'es-toolkit'

/**
 * Splits a card into the parts that devices synchronize separately. Each key
 * is an RFC 6901 JSON Pointer to the part.
 *
 * The first level of the card gives one part for each key. `extensions`,
 * `extensions.airi`, and `extensions.airi.modules` give one part for each of
 * their keys. Absent and `null` values give no part.
 *
 * Pass the built-in variants for a card that every device creates with the same
 * id. The result then holds only the parts that differ from all of them. A
 * device creates the card once, in the language of that time, so the stored
 * card can match a variant other than the current one.
 *
 * @example
 * splitCard({ name: 'Luna', extensions: { airi: { modules: { speech: { provider: 'a' } }, agents: {} } } })
 * // => { '/name': 'Luna', '/extensions/airi/modules/speech': { provider: 'a' }, '/extensions/airi/agents': {} }
 */
export function splitCard(card: AiriCard, builtIns: AiriCard[] = []): DocumentFields {
  const fields: DocumentFields = splitCardFields(card)

  // A part that equals a built-in card is not an edit by the user. Each
  // device creates the built-in card in its own language, so such a part
  // must not leave the device.
  const defaults = builtIns.map(builtIn => splitCard(builtIn))
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => !defaults.some(candidate => isEqual(value, candidate[key]))))
}

/**
 * Builds a card from its parts. The function ignores keys that {@link splitCard}
 * cannot produce.
 *
 * Pass the same `builtIn` that {@link splitCard} got. The parts that `fields`
 * lacks then come from the built-in card.
 *
 * The result is not validated. The caller must normalize it before use.
 */
export function joinCard(fields: DocumentFields, builtIn?: AiriCard): Record<string, unknown> {
  return joinCardFields({ ...(builtIn && splitCard(builtIn)), ...fields })
}

import { sameRoute } from '../../evidence/contract'
import { normalizeRoute } from '../../system/protocol'

const issued = new WeakSet()

export function issueLease(input) {
  const lease = normalizeRoute(input)
  Object.freeze(lease.historicalStates)
  Object.freeze(lease)
  issued.add(lease)
  return lease
}

export function leaseSnapshot(input) {
  return issued.has(input) ? input : normalizeRoute(input)
}

export function sameLease(left, right) {
  return (left === right && issued.has(left)) || sameRoute(left, right)
}

export function getRoute(host) {
  try {
    return leaseSnapshot(host.getRoute())
  }
  catch { return null }
}

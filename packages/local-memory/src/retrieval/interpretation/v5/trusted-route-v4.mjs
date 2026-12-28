import { normalizeRoute, sameRoute } from '../../evidence/contract'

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

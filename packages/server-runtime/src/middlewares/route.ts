import type { RouteTargetExpression, WebSocketEvent } from '@proj-airi/server-shared/types'

import type { AuthenticatedPeer } from '../types'

import { getPeerLabels, matchesDestinations, matchesLabelSelectors } from './route/match-expression'

export type RouteDecision
  = | { type: 'drop' }
    | { type: 'broadcast' }
    | { type: 'targets', targetIds: Set<string> }

export interface RoutingPolicy {
  allowExtensions?: string[]
  denyExtensions?: string[]
  allowLabels?: string[]
  denyLabels?: string[]
}

export interface RouteContext {
  event: WebSocketEvent
  fromPeer: AuthenticatedPeer
  peers: Map<string, AuthenticatedPeer>
  destinations?: Array<string | RouteTargetExpression>
}

export type RouteMiddleware = (context: RouteContext) => RouteDecision | void

type DestinationList = Array<string | RouteTargetExpression>

/**
 * Detects whether a peer calls itself a devtools sender, for a log or a diagnostic view.
 *
 * The labels and the module name come from the peer, so this answer is a hint, not a grant. See {@link isBypassPeer}.
 */
export function isDevtoolsPeer(peer: AuthenticatedPeer) {
  const devtoolsLabel = getPeerLabels(peer).devtools
  const isDevtoolsLabel = devtoolsLabel === 'true' || devtoolsLabel === '1'
  return Boolean(isDevtoolsLabel || peer.name.includes('devtools'))
}

/**
 * The extension id that a peer reports, or an empty string. A module names the extension that owns it, so the module
 * identity wins over the handshake identity. The peer sends both, so a policy can narrow delivery with them but cannot
 * take an extension id as proof of who the peer is.
 */
function getPeerExtensionId(peer: AuthenticatedPeer) {
  return peer.identity?.extension.id ?? peer.extensionIdentity?.id ?? ''
}

/**
 * Decides whether the server lets a peer deliver an event with `route.bypass`.
 *
 * Only the peer id that the server assigns to the connection can grant this. A peer declares its extension id itself,
 * in `metadata.source.extension.id`, in `extension:announce`, or in `extension:authenticate`, so any client that holds
 * the auth token can claim a listed extension id. Labels and module names come from the peer for the same reason.
 */
export function isBypassPeer(peer: AuthenticatedPeer, allowed?: readonly string[]) {
  if (!peer.authenticated || !allowed?.length)
    return false

  return allowed.includes(peer.peer.id)
}

/**
 * Evaluates whether a peer is allowed by the active routing policy.
 *
 * Use when:
 * - Building a target list from the connected peer registry
 * - Enforcing allow/deny lists before broadcasting an event
 *
 * Expects:
 * - Unauthenticated peers must never be considered routable targets
 *
 * Returns:
 * - `true` when the peer is authenticated and satisfies all policy constraints
 */
export function peerMatchesPolicy(peer: AuthenticatedPeer, policy: RoutingPolicy) {
  if (!peer.authenticated) {
    return false
  }

  const extensionId = getPeerExtensionId(peer)

  if (policy.allowExtensions?.length && !policy.allowExtensions.includes(extensionId)) {
    return false
  }

  if (policy.denyExtensions?.length && policy.denyExtensions.includes(extensionId)) {
    return false
  }

  const labels = getPeerLabels(peer)
  if (policy.allowLabels?.length && !matchesLabelSelectors(policy.allowLabels, labels)) {
    return false
  }

  if (policy.denyLabels?.length && matchesLabelSelectors(policy.denyLabels, labels)) {
    return false
  }

  return true
}

/**
 * Creates a routing middleware from a static allow/deny policy.
 *
 * Use when:
 * - Server-wide routing rules should be applied consistently
 * - Destination filtering should be derived from peer metadata instead of event payloads
 *
 * Expects:
 * - Route bypass authorization to be handled by the caller, not by the policy itself
 *
 * Returns:
 * - A middleware that narrows delivery to the peers allowed by the policy
 */
export function createPolicyMiddleware(policy: RoutingPolicy): RouteMiddleware {
  return ({ peers }) => {
    const targetIds = new Set<string>()
    for (const [id, peer] of peers.entries()) {
      if (peerMatchesPolicy(peer, policy)) {
        targetIds.add(id)
      }
    }

    return { type: 'targets', targetIds }
  }
}

/**
 * Collects explicit route destinations from the route envelope or event payload.
 *
 * Use when:
 * - Routing middleware needs the effective destination override for a websocket event
 * - Callers must preserve explicit empty destination lists instead of falling back to broadcast
 *
 * Expects:
 * - A websocket event whose `route.destinations` or `data.destinations` may be present
 * - `data.destinations` is only treated as valid when it is an array-shaped override
 *
 * Returns:
 * - The explicit destination list when present
 * - `undefined` when no destination override was provided
 */
export function collectDestinations(
  event: WebSocketEvent | (Omit<WebSocketEvent, 'metadata'> & Partial<Pick<WebSocketEvent, 'metadata'>>),
): DestinationList | undefined {
  if (event.route && 'destinations' in event.route) {
    return event.route.destinations
  }

  const data = event.data as unknown
  if (typeof data === 'object' && data !== null && 'destinations' in data && Array.isArray(data.destinations)) {
    return data.destinations
  }

  return undefined
}

export { matchesDestinations }

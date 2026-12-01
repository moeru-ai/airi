/** A dispatch whose outcome still needs confirmation. */
export interface UnconfirmedDispatch {
  dispatchId: string
  toolName: string
  at: string
}

export interface AuditDispatchEvent {
  event: string
  at: string
  toolName: string
  result?: Record<string, unknown>
}

export function trackUnconfirmedDispatch(open: Map<string, UnconfirmedDispatch>, entry: AuditDispatchEvent) {
  const { result } = entry
  if (!result || typeof result.dispatchId !== 'string')
    return
  const { dispatchId } = result

  if (entry.event === 'dispatching') {
    open.set(dispatchId, { dispatchId, toolName: entry.toolName, at: entry.at })
    return
  }

  const accepted = entry.event === 'executed'
    && result.performed !== false
    && result.timedOut !== true
    && result.terminalLifecycle !== 'unknown'
  if (accepted || entry.event === 'denied' || result.noNewDispatch === true)
    open.delete(dispatchId)
}

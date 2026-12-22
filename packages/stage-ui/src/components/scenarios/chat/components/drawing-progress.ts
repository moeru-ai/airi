// A fixed set of drawings for the preview. No tool result or model output feeds this view.
const drawings = ['a', 'b', 'c'] as const

/** Evidence for one file in the sample export. */
export interface Drawing {
  stepId: typeof drawings[number]
  authorization: 'granted' | 'not_required' | 'denied' | 'pending' | 'unknown'
  dispatch: 'delivered' | 'not_dispatched' | 'unknown'
  result: 'verified' | 'not_verified' | 'not_run' | 'unknown'
  freshness: 'unchanged' | 'changed' | 'dependency_changed' | 'unknown'
}

function statusOf(step: Drawing | undefined, closed: boolean) {
  if (closed)
    return 'unavailable'
  if (step?.freshness === 'changed' || step?.freshness === 'dependency_changed')
    return 'stale'
  if (step?.freshness !== 'unchanged')
    return 'unknown'
  if (step.dispatch === 'not_dispatched')
    return 'not-sent'
  if (step.dispatch !== 'delivered' || (step.authorization !== 'granted' && step.authorization !== 'not_required'))
    return 'unknown'
  if (step.result === 'verified')
    return 'matched'
  return step.result === 'not_verified' ? 'mismatch' : 'waiting'
}

/** Only a unique, current match counts. Closing the preview retires all of its evidence. */
export function summarizeDrawings(steps: readonly Drawing[], closed = false) {
  const rows = drawings.map((id) => {
    const matches = steps.filter(step => step.stepId === id)
    return { name: `${id.toUpperCase()}.pdf`, status: statusOf(matches.length === 1 ? matches[0] : undefined, closed) } as const
  })

  if (closed)
    return { rows, count: undefined, note: 'closed' } as const

  const unresolved = rows.filter(row => row.status !== 'matched')
  const count = rows.length - unresolved.length
  if (unresolved.length === 0)
    return { rows, count, note: 'matched' } as const

  const [row] = unresolved
  if (unresolved.length === 1 && row && (row.status === 'stale' || row.status === 'waiting'))
    return { rows, count, note: row.status, name: row.name } as const

  return { rows, count, note: 'unknown' } as const
}

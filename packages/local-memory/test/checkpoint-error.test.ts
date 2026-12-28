import { expect, it } from 'vitest'

import { checkpointError } from '../src/checkpoint-error'

it('keeps a classified cancellation intact', () => {
  const cause = Object.freeze(Object.assign(new Error('cancelled'), { reason: 'cancelled' }))
  expect(checkpointError(cause)).toBe(cause)
})

it('maps frozen and primitive checkpoint failures without modifying the cause', () => {
  const cause = Object.freeze(new Error('deadline'))
  expect(checkpointError(cause)).toMatchObject({ reason: 'deadline', cause })
  expect(cause).not.toHaveProperty('reason')
  expect(checkpointError('cancelled')).toMatchObject({ reason: 'cancelled', cause: 'cancelled' })
  expect(checkpointError(null)).toMatchObject({ reason: 'internal-failure' })
})

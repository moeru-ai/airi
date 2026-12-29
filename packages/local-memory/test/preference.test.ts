import { expect, it } from 'vitest'

import { extractAssertion, matchesPreferenceType } from '../src/formation-extraction'

it.each([
  ['coffee without milk', 'milk', false],
  ['coffee over tea', 'tea', false],
  ['ceramic mugs for tea', 'drink', false],
  ['green tea after lunch', 'tea', true],
  ['coffee instead of tea', 'tea', false],
  ['tea before dinner', 'drink', true],
  ['a flask with water', 'drink', false],
  ['tea cups', 'drink', false],
  ['avoiding cocoa', 'drink', false],
  ['skipping coffee', 'coffee', false],
  ['pears until Friday', 'fruit', false],
  ['tea on weekends', 'drink', false],
  ['guitar for now', 'instrument', false],
  ['no milk', 'milk', false],
  ['coffee rather than tea', 'tea', false],
  ['tea unless served with milk', 'milk', false],
  ['coffee bina milk', 'milk', false],
])('checks the object in %s against %s', (value, type, expected) => {
  expect(matchesPreferenceType(value, type)).toBe(expected)
})

it.each(['I prefer tea if available.', 'I prefer tea today.', 'I prefer tea temporarily.', 'I prefer tea and coffee.'])('rejects %s', (statement) => {
  expect(extractAssertion(statement)).toBeUndefined()
})

it.each(['\u092E\u0941\u091D\u0947 tea \u092A\u0938\u0902\u0926 \u0939\u0948.', '\u79C1\u306Ftea\u304C\u597D\u304D\u3067\u3059\u3002'])('preserves the original preference in %s', (statement) => {
  expect(extractAssertion(statement)?.value).toBe('tea')
})

import { describe, expect, it } from 'vitest'

import { readUsername, suggestUsername } from './username'

describe('suggestUsername', () => {
  it('uses the part of the email address before the at sign', () => {
    expect(suggestUsername({ email: 'Ada.Lovelace+test@example.com', name: 'Ada' })).toBe('ada_lovelace_test')
  })

  it('uses the display name when the email address gives too few characters', () => {
    expect(suggestUsername({ email: 'a@example.com', name: 'Grace Hopper' })).toBe('grace_hopper')
  })

  it('keeps at most 20 characters without an underscore at the end', () => {
    expect(suggestUsername({ email: 'abcdefghijklmnopqrs_tuvwxyz@example.com' })).toBe('abcdefghijklmnopqrs')
  })

  it('returns an empty string when nothing gives three characters', () => {
    expect(suggestUsername({ email: null, name: '名字' })).toBe('')
  })
})

describe('readUsername', () => {
  it('reads the handle of a session user', () => {
    expect(readUsername({ id: 'user-1', username: 'ada' })).toBe('ada')
    expect(readUsername({ id: 'user-1', username: null })).toBeNull()
    expect(readUsername({ id: 'user-1' })).toBeNull()
    expect(readUsername(null)).toBeNull()
  })
})

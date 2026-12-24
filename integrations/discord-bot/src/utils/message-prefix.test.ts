import { describe, expect, it } from 'vitest'

import { messagePrefixOf } from './message-prefix'

const speaker = { id: 'user-1', displayName: 'Speaker', nickname: 'Speaker' }
const unnamed = { id: 'user-1', displayName: '', nickname: '' }

describe('messagePrefixOf', () => {
  it.each([
    ['a server', { guildId: 'guild-1', guildName: 'Example', guildMember: speaker }, '(From Discord user Speaker on server \'Example\'): '],
    ['a server without a known name', { guildId: 'guild-1', guildMember: speaker }, '(From Discord user Speaker on a server): '],
    ['a direct message', { guildMember: speaker }, '(From Discord user Speaker in Direct Message): '],
    ['a user without a name', { guildId: 'guild-1', guildName: 'Example', guildMember: unnamed }, '(From Discord user on server \'Example\'): '],
    ['an unknown user', { guildId: 'guild-1', guildName: 'Example' }, '(From Discord user on server \'Example\'): '],
  ])('names the sender for %s', (_case, discord, expected) => {
    expect(messagePrefixOf(discord)).toBe(expected)
  })
})

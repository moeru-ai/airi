import type { Discord } from '@proj-airi/server-shared/types'

/**
 * Names the sender of a Discord message. AIRI puts this prefix before the text, so the character knows who typed or
 * said it.
 *
 * @example
 * messagePrefixOf({ guildName: 'Example', guildMember: { id: '1', displayName: 'Alice', nickname: 'Alice' } })
 * // => "(From Discord user Alice on server 'Example'): "
 */
export function messagePrefixOf(discord?: Discord): string {
  const displayName = discord?.guildMember?.displayName
  const sender = displayName ? `Discord user ${displayName}` : 'Discord user'

  let place = 'in Direct Message'
  if (discord?.guildName)
    place = `on server '${discord.guildName}'`
  else if (discord?.guildId)
    place = 'on a server'

  return `(From ${sender} ${place}): `
}

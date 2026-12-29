import minecraftData from 'minecraft-data'

import { describe, expect, it } from 'vitest'

import { McData } from './mcdata'

const baseRegistry = minecraftData('1.21.4')

function createMcDataWithBlocks(blockNames: string[]): McData {
  const blocksByName: typeof baseRegistry.blocksByName = {}
  for (const name of blockNames) {
    blocksByName[name] = baseRegistry.blocksByName[name]
  }

  return new McData({
    ...baseRegistry,
    blocksByName,
  })
}

describe('mcData.getClosestBlockName', () => {
  it('returns the exact block name instead of a shorter suffix block', () => {
    const mcData = createMcDataWithBlocks(['stone', 'cobblestone'])

    expect(mcData.getClosestBlockName('cobblestone')).toBe('cobblestone')
  })

  it('picks the closest edit-distance match over unrelated short block names', () => {
    const mcData = createMcDataWithBlocks(['air', 'sand', 'oak_planks'])

    expect(mcData.getClosestBlockName('oak_plank')).toBe('oak_planks')
  })

  it('returns null when the registry has no blocks', () => {
    const mcData = createMcDataWithBlocks([])

    expect(mcData.getClosestBlockName('stone')).toBeNull()
  })
})

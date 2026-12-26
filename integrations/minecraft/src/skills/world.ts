import type { Block } from 'prismarine-block'
import type { Entity } from 'prismarine-entity'
import type { Item } from 'prismarine-item'

import type { Mineflayer } from '../libs/mineflayer'

import pf from 'mineflayer-pathfinder'

import { Vec3 } from 'vec3'

import { McData } from '../utils/mcdata'

/**
 * Default radius (in blocks) for the bot's "vision" — how far skill-level scans look for blocks,
 * entities, players, etc. Raised from the original 16 to 48 so Airi can find/act on things farther
 * away (cows to hunt, ores to mine, drops to collect). This only affects in-bot scanning work — it
 * does NOT meaningfully change backbone-LLM token cost, because scan results stay in the sandbox/
 * skills and never enter the prompt (only the compact [PERCEPTION] name summary does). The real
 * cost of a larger radius is CPU (findBlocks scans more chunks) and pathfinding to distant targets.
 */
const DEFAULT_SCAN_RADIUS = 48

export function getNearestFreeSpace(
  mineflayer: Mineflayer,
  size: number = 1,
  distance: number = 8,
): Vec3 | undefined {
  /**
   * Get the nearest empty space with solid blocks beneath it of the given size.
   * @param {number} size - The (size x size) of the space to find, default 1.
   * @param {number} distance - The maximum distance to search, default 8.
   * @returns {Vec3} - The south west corner position of the nearest free space.
   * @example
   * let position = world.getNearestFreeSpace( 1, 8);
   */
  const empty_pos = mineflayer.bot.findBlocks({
    matching: (block: Block | null) => {
      return block !== null && block.name === 'air'
    },
    maxDistance: distance,
    count: 1000,
  })

  for (let i = 0; i < empty_pos.length; i++) {
    let empty = true
    for (let x = 0; x < size; x++) {
      for (let z = 0; z < size; z++) {
        const top = mineflayer.bot.blockAt(empty_pos[i].offset(x, 0, z))
        const bottom = mineflayer.bot.blockAt(empty_pos[i].offset(x, -1, z))
        if (
          !top
          || top.name !== 'air'
          || !bottom
          || (bottom.drops?.length ?? 0) === 0
          || !bottom.diggable
        ) {
          empty = false
          break
        }
      }
      if (!empty)
        break
    }
    if (empty) {
      const pos = empty_pos[i]
      return new Vec3(pos.x, pos.y, pos.z)
    }
  }
  return undefined
}

export function getNearestBlocks(mineflayer: Mineflayer, blockTypes: string[] | string | null = null, distance: number = DEFAULT_SCAN_RADIUS, count: number = 10000): Block[] {
  const mcData = McData.fromBot(mineflayer.bot)
  const blockNames = blockTypes === null
    ? mcData.getAllBlocks(['air']).map(block => block.name)
    : (Array.isArray(blockTypes) ? blockTypes : [blockTypes])
        .map((name) => {
          const id = mcData.getBlockId(name)
          if (id)
            return name

          const closest = mcData.getClosestBlockName(name)
          const suggestion = closest ? `; did you mean ${closest}?` : ''
          throw new Error(`Unknown block type: ${name}${suggestion}`)
        })

  const blockNameSet = new Set(blockNames)
  const positions = mineflayer.bot.findBlocks({
    matching: block => block && blockNameSet.has(block.name),
    maxDistance: distance,
    count,
  })

  return positions
    .map((pos) => {
      const block = mineflayer.bot.blockAt(pos)
      const dist = pos.distanceTo(mineflayer.bot.entity.position)
      return block ? { block, distance: dist } : null
    })
    .filter((item): item is { block: Block, distance: number } => item !== null)
    .sort((a, b) => a.distance - b.distance)
    .map(item => item.block)
}

export function getNearestBlock(mineflayer: Mineflayer, blockType: string, distance: number = DEFAULT_SCAN_RADIUS): Block | null {
  const blocks = getNearestBlocks(mineflayer, blockType, distance, 1)
  return blocks[0] || null
}

export function getNearbyEntities(mineflayer: Mineflayer, maxDistance: number = DEFAULT_SCAN_RADIUS): Entity[] {
  return Object.values(mineflayer.bot.entities)
    .filter((entity): entity is Entity =>
      entity !== null
      && entity.position.distanceTo(mineflayer.bot.entity.position) <= maxDistance,
    )
    .sort((a, b) =>
      a.position.distanceTo(mineflayer.bot.entity.position)
      - b.position.distanceTo(mineflayer.bot.entity.position),
    )
}

export function getNearestEntityWhere(mineflayer: Mineflayer, predicate: (entity: Entity) => boolean, maxDistance: number = DEFAULT_SCAN_RADIUS): Entity | null {
  return mineflayer.bot.nearestEntity(entity =>
    predicate(entity)
    && mineflayer.bot.entity.position.distanceTo(entity.position) < maxDistance,
  )
}

export function getNearbyPlayers(mineflayer: Mineflayer, maxDistance: number = DEFAULT_SCAN_RADIUS): Entity[] {
  return getNearbyEntities(mineflayer, maxDistance)
    .filter(entity =>
      entity.type === 'player'
      && entity.username !== mineflayer.bot.username,
    )
}

export function getInventoryStacks(mineflayer: Mineflayer): Item[] {
  return mineflayer.bot.inventory.items().filter((item): item is Item => item !== null)
}

export function getInventoryCounts(mineflayer: Mineflayer): Record<string, number> {
  return getInventoryStacks(mineflayer).reduce((counts, item) => {
    counts[item.name] = (counts[item.name] || 0) + item.count
    return counts
  }, {} as Record<string, number>)
}

export function getCraftableItems(mineflayer: Mineflayer): string[] {
  // Only use a placed crafting table Block, not an Item from inventory
  // recipesFor expects a Block instance or null (for 2x2 inventory crafting)
  const table = getNearestBlock(mineflayer, 'crafting_table')
  // Use bot's registry to get items - this ensures IDs match the server version
  const registry = mineflayer.bot.registry
  return Object.values(registry.items)
    .filter(item => mineflayer.bot.recipesFor(item.id, null, 1, table).length > 0)
    .map(item => item.name)
}

export function getPosition(mineflayer: Mineflayer): Vec3 {
  const pos = mineflayer.bot.entity.position
  return new Vec3(pos.x, pos.y, pos.z)
}

export function getNearbyEntityTypes(mineflayer: Mineflayer): string[] {
  return [...new Set(
    getNearbyEntities(mineflayer, 16)
      .map(mob => mob.name)
      .filter((name): name is string => name !== undefined),
  )]
}

export function getNearbyPlayerNames(mineflayer: Mineflayer): string[] {
  return [...new Set(
    getNearbyPlayers(mineflayer, 64)
      .map(player => player.username)
      .filter((name): name is string =>
        name !== undefined
        && name !== mineflayer.bot.username,
      ),
  )]
}

export function getNearbyBlockTypes(mineflayer: Mineflayer, distance: number = DEFAULT_SCAN_RADIUS): string[] {
  return [...new Set(
    getNearestBlocks(mineflayer, null, distance)
      .map(block => block.name),
  )]
}

export async function isClearPath(mineflayer: Mineflayer, target: Entity): Promise<boolean> {
  const movements = new pf.Movements(mineflayer.bot)
  movements.canDig = false
  // movements.canPlaceOn = false // TODO: fix this

  const goal = new pf.goals.GoalNear(
    target.position.x,
    target.position.y,
    target.position.z,
    1,
  )

  const path = await mineflayer.bot.pathfinder.getPathTo(movements, goal, 100)
  return path.status === 'success'
}

export function shouldPlaceTorch(mineflayer: Mineflayer): boolean {
  // if (!mineflayer.bot.modes.isOn('torch_placing') || mineflayer.bot.interrupt_code) {
  //   return false
  // }

  const pos = getPosition(mineflayer)
  const nearestTorch = getNearestBlock(mineflayer, 'torch', 6)
    || getNearestBlock(mineflayer, 'wall_torch', 6)

  if (nearestTorch) {
    return false
  }

  const block = mineflayer.bot.blockAt(pos)
  const hasTorch = mineflayer.bot.inventory.items().some(item => item?.name === 'torch')

  return Boolean(hasTorch && block?.name === 'air')
}

export function getBiomeName(mineflayer: Mineflayer): string {
  const biomeId = mineflayer.bot.world.getBiome(mineflayer.bot.entity.position)
  return mineflayer.bot.registry.biomes[biomeId]?.name ?? 'unknown'
}

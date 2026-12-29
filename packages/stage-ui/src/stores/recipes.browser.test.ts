import { bootstrapClientStorage, resetClientStorageForTesting } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { prefixStorage } from 'unstorage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storage } from '../database/storage'
import { capabilityOf } from '../libs/recipe-content'
import { useRecipesStore } from './recipes'

const records = prefixStorage(storage, 'recipes')
const stores: ReturnType<typeof createPinia>[] = []

/** Each store stands for one window. */
function createStore() {
  const pinia = createPinia()
  stores.push(pinia)
  return useRecipesStore(pinia)
}

describe('recipes store', () => {
  beforeEach(async () => {
    await records.clear()
    localStorage.removeItem('recipes/custom')
  })

  afterEach(async () => {
    for (const pinia of stores.splice(0))
      disposePinia(pinia)
    localStorage.removeItem('recipes/custom')
    await records.clear()
  })

  it('leaves offline recipes available and ignores prior network grants on Steam', async () => {
    const direct = createStore()
    const fields = { description: 'A list.', instructions: 'Make a list.', keywords: [], enabled: true }
    await direct.add({ ...fields, name: 'Notes' })
    await direct.add({ ...fields, name: 'Remote', permissions: [{ kind: 'network', purpose: 'Load a list.', allowed: true }] })
    const saved = direct.recipes.find(recipe => recipe.name === 'Remote')!
    expect(capabilityOf(saved, 'network', direct.recipes)).toBe('allowed')
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    try {
      const steam = createStore()
      await steam.ready()
      expect(steam.recipes.map(recipe => recipe.name)).toEqual(['Notes'])
      expect(steam.usable.map(recipe => recipe.name)).toEqual(['Notes'])
      expect(capabilityOf(saved, 'network', steam.recipes)).toBe('missing')
    }
    finally {
      vi.unstubAllEnvs()
    }
    const reopened = createStore()
    await reopened.ready()
    expect(reopened.recipes.map(recipe => recipe.name)).toContain('Remote')
  })

  // A model proposal waits for the owner. After one approval it runs without asking again.
  it('keeps a model proposal unusable until the owner approves and enables it', async () => {
    const recipes = createStore()
    const proposal = (await recipes.propose({ name: 'Game night', description: 'Starts a game.', instructions: 'Open the game.', keywords: ['想玩粥了'] }, 'model'))!
    expect(recipes.usable.some(recipe => recipe.id === proposal.id)).toBe(false)

    await recipes.approve(proposal.id)
    await recipes.setEnabled(proposal.id, true)

    expect(recipes.usable.some(recipe => recipe.id === proposal.id)).toBe(true)
  })

  it('approves the owner own recipes as they are added', async () => {
    const recipes = createStore()
    await recipes.add({ name: 'Music', description: 'Plays music.', instructions: 'Play music.', keywords: [], enabled: true })

    expect(recipes.usable.map(recipe => recipe.name)).toEqual(['Music'])
  })

  // Editing changes what a recipe does, never who wrote it or whether the owner approved it.
  it('edits a recipe and keeps its source, switch, and approval', async () => {
    const recipes = createStore()
    const proposal = (await recipes.propose({ name: 'Summaries', description: 'Recaps.', instructions: 'List goals.', keywords: [] }, 'model'))!

    await recipes.update(proposal.id, { name: 'Recap', description: 'When the owner asks.', instructions: 'List goals and decisions.', keywords: ['总结'] }, undefined)

    expect(recipes.recipes.find(recipe => recipe.id === proposal.id)).toEqual({
      id: proposal.id,
      name: 'Recap',
      description: 'When the owner asks.',
      instructions: 'List goals and decisions.',
      keywords: ['总结'],
      source: 'model',
      enabled: false,
      approved: false,
    })
  })

  // The editor stays open while the owner switches or approves the recipe, maybe in another window.
  it('keeps every field of changes that overlap, and never brings a removed recipe back', async () => {
    const chat = createStore()
    const settings = createStore()
    const proposal = (await chat.propose({ name: 'Summaries', description: 'Recaps.', instructions: 'List goals.', keywords: [] }, 'model'))!

    await Promise.all([
      settings.update(proposal.id, { name: 'Recap', description: 'When the owner asks.', instructions: 'List goals and decisions.', keywords: ['总结'] }, undefined),
      chat.approve(proposal.id),
      chat.setEnabled(proposal.id, true),
    ])

    await vi.waitFor(() => expect(settings.recipes.find(recipe => recipe.id === proposal.id)).toMatchObject({ name: 'Recap', approved: true, enabled: true }))

    await chat.remove(proposal.id)
    await settings.setEnabled(proposal.id, false)

    expect(await records.getItemRaw(proposal.id)).toEqual({ id: proposal.id, updatedAt: expect.any(Number), deleted: true })
  })

  it('keeps the recipes across restarts and shows a change in every window', async () => {
    const chat = createStore()
    const settings = createStore()
    await settings.add({ name: 'Music', description: 'Plays music.', instructions: 'Play music.', keywords: [], enabled: true })
    const music = settings.recipes[0]!

    await vi.waitFor(() => expect(chat.usable.map(recipe => recipe.id)).toEqual([music.id]))
    const restarted = createStore()
    await vi.waitFor(() => expect(restarted.recipes.map(recipe => recipe.id)).toEqual([music.id]))

    await settings.remove(music.id)

    await vi.waitFor(() => expect(chat.recipes).toEqual([]))
    // The removal stays as a tombstone.
    expect(await records.getItemRaw(music.id)).toEqual({ id: music.id, updatedAt: expect.any(Number), deleted: true })
  })

  it('moves the recipes from localStorage once, with their ids and order, before it is ready', async () => {
    const stored = [
      { id: 'user:b', name: 'Second added first', description: '', instructions: 'B.', keywords: [], source: 'user', enabled: true, approved: true },
      { id: 'model:a', name: 'Added later', description: '', instructions: 'A.', keywords: ['a'], source: 'model', enabled: false, approved: false },
    ]
    await resetClientStorageForTesting({ bootstrap: false })
    localStorage.setItem('recipes/custom', JSON.stringify(stored))
    await bootstrapClientStorage()

    const recipes = createStore()
    await recipes.ready()

    expect(recipes.recipes).toEqual(stored)
    // The record of the earlier layout stays after the move, so a repair can read it again.
    expect(localStorage.getItem('recipes/custom')).not.toBeNull()
  })
})

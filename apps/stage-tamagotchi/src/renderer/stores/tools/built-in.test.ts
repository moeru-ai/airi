import type { ExecutableTool } from '@xsai/text'

import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function executableTool(name: string): ExecutableTool {
  return {
    name,
    inputSchema: { schema: { type: 'object', properties: {} } },
    execute: vi.fn(),
  }
}

vi.mock('./builtin/image-journal', () => ({
  imageJournalTools: vi.fn(async () => [executableTool('image_journal')]),
}))
vi.mock('./builtin/weather', () => ({
  weatherTools: vi.fn(async () => [executableTool('get_weather')]),
}))
vi.mock('./builtin/widgets', () => ({
  widgetsTools: vi.fn(async () => [executableTool('stage_widgets')]),
}))

describe('useTamagotchiBuiltinToolsStore', async () => {
  const { useTamagotchiBuiltinToolsStore } = await import('./built-in')

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('registers built-in executors as request-selected tools', async () => {
    const toolsStore = useLlmToolsStore()

    await useTamagotchiBuiltinToolsStore().refresh()

    expect(toolsStore.activeTools).toEqual([])
    expect(toolsStore.tools.map(tool => ({
      id: tool.id,
      defaultActive: tool.defaultActive,
    }))).toEqual([
      { id: 'tamagotchi:image_journal', defaultActive: false },
      { id: 'tamagotchi:stage_widgets', defaultActive: false },
      { id: 'tamagotchi:get_weather', defaultActive: false },
      { id: 'tamagotchi:routine_query', defaultActive: false },
      { id: 'tamagotchi:routine_propose_change', defaultActive: false },
    ])
    expect(toolsStore.getToolsByNames('computer_use', 'computer_use_read_image')).toEqual([])
    expect(toolsStore.getToolsByNames('get_weather')[0]?.name).toBe('get_weather')
    // A rerun carries no tool references. A tool that needs explicit selection could not run again.
    expect(toolsStore.tools.filter(tool => tool.requiresExplicitSelection)).toEqual([])
    expect(toolsStore.getToolsByNames('routine_query', 'routine_propose_change').map(tool => tool.name)).toEqual(['routine_query', 'routine_propose_change'])
  })
})

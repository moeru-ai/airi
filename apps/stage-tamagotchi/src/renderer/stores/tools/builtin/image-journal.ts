import type { ResolvedArtistryConfig } from '@proj-airi/stage-ui/stores/modules/artistry'
import type { ToolAttributionContext } from '@proj-airi/stage-ui/types/chat'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'
import type { JsonSchema } from 'xsschema'

import { defineInvoke } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/renderer'
import { artistryGenerateHeadless, errorMessageFromValue } from '@proj-airi/stage-shared'
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { useCharacterRuntimeConfig } from '@proj-airi/stage-ui/stores/character'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { resolveArtistryConfigFromStore, useArtistryStore } from '@proj-airi/stage-ui/stores/modules/artistry'
import { tool } from '@xsai/text'
import { intlFormat } from 'date-fns'

import * as v from 'valibot'

import { widgetsAdd } from '../../../../shared/eventa'

interface ToolExecutionContext {
  attribution?: ToolAttributionContext
}

function resolveTargetCharacter(sessionId?: string) {
  const runtimeConfig = useCharacterRuntimeConfig()
  return (sessionId ? runtimeConfig.resolveForSession(sessionId) : undefined)
    ?? runtimeConfig.resolveStageCharacter()
}

export function getArtistryConfig(): ResolvedArtistryConfig {
  return resolveArtistryConfigFromStore(useArtistryStore())
}

function createInvokers() {
  const { context } = createContext(window.electron.ipcRenderer)
  return {
    generateHeadless: defineInvoke(context, artistryGenerateHeadless),
    addWidget: defineInvoke(context, widgetsAdd),
  }
}

type Invokers = ReturnType<typeof createInvokers>
let invokeCache: Invokers | undefined

function getInvokers(): Invokers {
  if (!invokeCache)
    invokeCache = createInvokers()
  return invokeCache
}

const imageJournalParams = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'apply'],
      description: 'Choose "create" to generate a new image, or "apply" to use an existing one.',
    },
    prompt: {
      type: ['string', 'null'],
      description: 'Description for the image (required for "create").',
    },
    title: {
      type: ['string', 'null'],
      description: 'Label for the entry (optional).',
    },
    query: {
      type: ['string', 'null'],
      description: 'Search term for existing images (required for "apply").',
    },
    mode: {
      type: ['string', 'null'],
      enum: ['inline', 'widget', 'bg', 'bg_widget', null],
      description: 'Display mode: "inline" (in chat), "widget" (overlay), "bg" (environment), or "bg_widget" (both). Defaults to character preference.',
    },
    width: {
      type: ['integer', 'null'],
      description: 'Output width in pixels. Set with height to override saved dimensions, including retries. OpenAI requires positive multiples of 16. Null uses defaults.',
    },
    height: {
      type: ['integer', 'null'],
      description: 'Output height in pixels. Set with width to override saved dimensions, including retries. OpenAI requires positive multiples of 16. Null uses defaults.',
    },
  },
  required: [
    'action',
    'prompt',
    'title',
    'query',
    'mode',
    'width',
    'height',
  ],
  additionalProperties: false,
} satisfies JsonSchema

const actionSchema = v.object({
  action: v.string(),
  prompt: v.nullish(v.string()),
  title: v.nullish(v.string()),
  query: v.nullish(v.string()),
  mode: v.nullish(v.picklist(['inline', 'widget', 'bg', 'bg_widget'])),
  width: v.nullish(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  height: v.nullish(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
})

async function executeCreateImageJournalEntry(params: v.InferOutput<typeof actionSchema>, sessionId?: string) {
  if (!params.prompt?.trim())
    throw new Error('prompt is required for image_journal.create')
  if ((params.width != null) !== (params.height != null))
    throw new Error('Set both width and height to override the image size, or set both to null to use defaults.')

  const backgroundStore = useBackgroundStore()
  const cardStore = useAiriCardStore()
  const runtimeConfig = useCharacterRuntimeConfig()
  const resolved = resolveTargetCharacter(sessionId)
  const targetCardId = resolved?.characterId
  const artistryConfig = resolved?.artistry ?? runtimeConfig.resolveAccountDefaults().artistry

  const title = params.title || `Generation ${intlFormat(new Date(), {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })}`

  // Resolve mode: explicit param > character fallback > global default (inline)
  const mode = params.mode || artistryConfig.spawnMode || 'inline'

  const { addWidget, generateHeadless } = getInvokers()

  try {
    const artistryResult = await generateHeadless({
      prompt: artistryConfig.promptPrefix ? `${artistryConfig.promptPrefix} ${params.prompt}` : params.prompt,
      model: artistryConfig.model,
      provider: artistryConfig.provider,
      // Explicit tool dimensions replace saved options as a pair. Prompt text alone does not set the API size.
      options: JSON.parse(JSON.stringify({
        ...artistryConfig.options,
        ...(params.width != null && params.height != null ? { width: params.width, height: params.height } : {}),
      })),
      globals: JSON.parse(JSON.stringify(artistryConfig.globals)),
    })

    if (artistryResult.error || (!artistryResult.base64 && !artistryResult.imageUrl)) {
      throw new Error(`Failed to generate image: ${artistryResult.error || 'No output received'}`)
    }

    let blob: Blob
    if (artistryResult.base64) {
      const response = await fetch(artistryResult.base64)
      blob = await response.blob()
    }
    else {
      const response = await fetch(artistryResult.imageUrl!)
      blob = await response.blob()
    }

    const entryId = await backgroundStore.addBackground('journal', blob, title, params.prompt, targetCardId)

    // Handle Application Logic based on Mode
    if (mode === 'bg' || mode === 'bg_widget') {
      if (targetCardId) {
        const card = cardStore.cards.get(targetCardId)
        if (card) {
          const extension = JSON.parse(JSON.stringify(card.extensions || {}))
          if (!extension.airi)
            extension.airi = {}
          if (!extension.airi.modules)
            extension.airi.modules = {}
          extension.airi.modules.activeBackgroundId = entryId
          await cardStore.updateCard(targetCardId, { ...card, extensions: extension })
        }
      }
    }

    if (mode === 'widget' || mode === 'bg_widget') {
      try {
        await addWidget({
          componentName: 'artistry',
          componentProps: {
            status: 'done',
            entryId,
            imageUrl: artistryResult.imageUrl || artistryResult.base64,
            prompt: params.prompt,
            title,
            _skipIngestion: true,
          },
          size: 'm',
          ttlMs: 0,
        })
      }
      catch (e) {
        console.warn('[ImageJournalTool] Failed to spawn Result widget', e)
      }
    }

    // The gallery owns image bytes. Tool results carry only metadata for the model and UI.
    return JSON.stringify({
      message: `Image created in ${mode} mode${mode === 'bg' || mode === 'bg_widget' ? ' and set as background' : ''}.`,
      entryId,
      title,
      prompt: params.prompt,
      mode,
    })
  }
  catch (e) {
    console.error('[ImageJournalTool] Failed to create entry', e)
    return `Error: ${errorMessageFromValue(e)}`
  }
}

async function executeSetAsBackground(params: { query?: string | null }, sessionId?: string) {
  if (!params.query?.trim())
    return 'Error: query is required for image_journal.apply. Provide a title or ID to search for.'

  const backgroundStore = useBackgroundStore()
  const cardStore = useAiriCardStore()
  const cardId = resolveTargetCharacter(sessionId)?.characterId
  const query = params.query.toLowerCase().trim()

  const entries = Array.from(backgroundStore.entries.values())
    .filter(e => e.characterId === null || e.characterId === cardId)

  let entry = entries.find(e => e.type === 'journal' && (e.id === query || e.id.toLowerCase().includes(query)))
  if (!entry)
    entry = entries.find(e => e.type === 'journal' && e.title.toLowerCase().includes(query))
  if (!entry)
    entry = entries.find(e => e.type !== 'journal' && e.title.toLowerCase().includes(query))

  if (entry) {
    try {
      if (cardId) {
        const card = cardStore.cards.get(cardId)
        if (card) {
          const extension = JSON.parse(JSON.stringify(card.extensions || {}))
          if (!extension.airi)
            extension.airi = {}
          if (!extension.airi.modules)
            extension.airi.modules = {}
          extension.airi.modules.activeBackgroundId = entry.id
          await cardStore.updateCard(cardId, { ...card, extensions: extension })
        }
      }
      return `Background set to "${entry.title}".`
    }
    catch (e) {
      return `Error applying "${entry.title}": ${errorMessageFromValue(e)}`
    }
  }

  const available = entries.filter(e => e.type === 'journal').map(e => e.title).slice(0, 10)
  return `No match for "${params.query}".${available.length > 0 ? ` Try: ${available.join(', ')}` : ''}`
}

async function executeImageJournalAction(input: unknown, options?: ToolExecutionContext) {
  const params = v.parse(actionSchema, input)
  if (params.action === 'create')
    return await executeCreateImageJournalEntry(params, options?.attribution?.sessionId)
  if (params.action === 'apply' || params.action === 'set_as_background')
    return await executeSetAsBackground(params, options?.attribution?.sessionId)
  return 'No action performed.'
}

export const IMAGE_JOURNAL_TOOL_NAME = 'image_journal'

const tools: Promise<ExecutableTool>[] = [
  Promise.resolve(tool({
    name: IMAGE_JOURNAL_TOOL_NAME,
    description: 'Manage AI-generated images. Use "create" to generate and display images. An optional "mode" (inline, widget, bg, bg_widget) can override the default character routing preference. Use "apply" to switch to an existing image from the journal.',
    execute: (params, options) => executeImageJournalAction(params, options as ToolExecutionContext | undefined),
    inputSchema: imageJournalParams as JSONSchema7,
    strict: true,
  })),
]

export const imageJournalTools = async () => Promise.all(tools)

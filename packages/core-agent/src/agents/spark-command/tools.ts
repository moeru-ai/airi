import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type { JSONSchema7 } from '@xsai/text'
import type { JsonSchema } from 'xsschema'
import type z from 'zod/v4'

import { tool } from '@xsai/text'
import { nanoid } from 'nanoid'
import { toJsonSchema } from 'xsschema'

import {
  normalizeSparkCommandDestinations,
  normalizeSparkCommandGuidanceOptions,
  normalizeSparkCommandMetadata,
  normalizeSparkCommandPersona,
  normalizeSparkCommandStringList,
  normalizeSparkCommandStringValue,
  sparkCommandToolSchema,
} from './schema'

function isJsonSchema(value: JsonSchema | boolean | JsonSchema[] | undefined): value is JsonSchema {
  return Boolean(value && !Array.isArray(value) && typeof value === 'object')
}

// NOTICE:
// Expand Zod 4.6 primitive type arrays back to `anyOf`.
// OpenRouter's Gemini conversion drops properties with type arrays while keeping `required`.
// Source: packages/core-agent/src/agents/spark-command/tools.test.ts
// Remove when OpenRouter/Gemini accepts primitive type arrays.
function expandPrimitiveTypeArrays(schema: JsonSchema): JsonSchema {
  const next: JsonSchema = { ...schema }

  if (next.properties) {
    next.properties = Object.fromEntries(
      Object.entries(next.properties).map(([key, value]) => [
        key,
        isJsonSchema(value) ? expandPrimitiveTypeArrays(value) : value,
      ]),
    )
  }

  if (Array.isArray(next.items)) {
    next.items = next.items.map(item => isJsonSchema(item) ? expandPrimitiveTypeArrays(item) : item)
  }
  else if (isJsonSchema(next.items)) {
    next.items = expandPrimitiveTypeArrays(next.items)
  }

  if (next.anyOf)
    next.anyOf = next.anyOf.map(value => isJsonSchema(value) ? expandPrimitiveTypeArrays(value) : value)

  if (next.oneOf)
    next.oneOf = next.oneOf.map(value => isJsonSchema(value) ? expandPrimitiveTypeArrays(value) : value)

  if (Array.isArray(next.type) && next.type.length > 0 && !next.anyOf && !next.oneOf) {
    const types = next.type
    delete next.type
    next.anyOf = types.map(type => ({ type }))
  }

  return next
}

/** Options for the Spark Command LLM tool. */
export interface CreateSparkCommandToolOptions {
  /** Receives a protocol-ready `spark:command` event. */
  sendSparkCommand: (command: WebSocketEvents['spark:command']) => void
}

/**
 * Creates the LLM tool that emits one `spark:command` event.
 *
 * The caller owns transport delivery. This function creates provider-facing schemas,
 * normalizes the tool payload, and passes the resulting event to `sendSparkCommand`.
 */
export async function createSparkCommandTool(options: CreateSparkCommandToolOptions) {
  // Keep the generated JSON Schema provider-neutral. Each provider adapter
  // converts unsupported schema forms before it sends the request.
  const parameters = expandPrimitiveTypeArrays(await toJsonSchema(sparkCommandToolSchema)) as JSONSchema7

  return [
    tool({
      name: 'builtIn_emitSparkCommand',
      description: 'Send a spark:command to one or more frontend-connected modules or sub-agents.',
      inputSchema: parameters,
      strict: false,
      execute: async (rawPayload) => {
        const payload = rawPayload as z.infer<typeof sparkCommandToolSchema>
        const command = {
          id: nanoid(),
          eventId: nanoid(),
          parentEventId: payload.parentEventId ?? undefined,
          commandId: nanoid(),
          interrupt: payload.interrupt ?? false,
          priority: payload.priority ?? 'normal',
          intent: payload.intent ?? 'action',
          ack: payload.ack ?? undefined,
          guidance: payload.guidance
            ? {
                type: payload.guidance.type,
                persona: normalizeSparkCommandPersona(payload.guidance.persona ?? undefined),
                options: normalizeSparkCommandGuidanceOptions(payload.guidance.options),
              }
            : undefined,
          contexts: payload.contexts?.map(context => ({
            id: nanoid(),
            contextId: nanoid(),
            lane: normalizeSparkCommandStringValue(context.lane),
            ideas: normalizeSparkCommandStringList(context.ideas),
            hints: normalizeSparkCommandStringList(context.hints),
            strategy: context.strategy,
            text: context.text,
            destinations: normalizeSparkCommandDestinations(context.destinations),
            metadata: normalizeSparkCommandMetadata(context.metadata ?? undefined),
          })),
          destinations: payload.destinations,
        } satisfies WebSocketEvents['spark:command']

        options.sendSparkCommand(command)

        // `destinations` is absent on the broadcast path: the channel sender in
        // stores/ai/chat-llm/tool-resolver.ts deletes it, because an explicit empty array reaches
        // no peer. Guard the .join so we don't surface "Cannot read properties of undefined
        // (reading 'join')" back to the LLM after a successful send.
        const dests = Array.isArray(command.destinations) && command.destinations.length > 0
          ? command.destinations.join(', ')
          : 'all authenticated peers (broadcast)'
        return `spark:command sent (${command.commandId}) to ${dests}`
      },
    }),
  ]
}

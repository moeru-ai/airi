import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type z from 'zod/v4'

import { rawTool } from '@xsai/tool'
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

/** Options for the Spark Command LLM tool. */
export interface CreateSparkCommandToolOptions {
  /** Receives a protocol-ready `spark:command` event. */
  sendSparkCommand: (command: WebSocketEvents['spark:command']) => void
}

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

/**
 * Recent zod versions emit `type: [...]` (sometimes alongside `anyOf`) for
 * unions instead of the canonical `anyOf` list alone. Provider adapters
 * expect the canonical form, so normalize: drop `type` where `anyOf`
 * exists, and expand scalar type arrays into `anyOf` entries. Type arrays
 * naming compound types (array/object) are left alone - their sibling
 * keywords (`items`, `properties`) only apply to one branch.
 */
function canonicalizeUnions<T>(schema: T): T {
  if (Array.isArray(schema))
    return schema.map(item => canonicalizeUnions(item)) as T

  if (schema && typeof schema === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(schema))
      out[key] = canonicalizeUnions(value)

    if (Array.isArray(out.anyOf)) {
      delete out.type
    }
    else if (
      Array.isArray(out.type)
      && out.type.every(t => typeof t === 'string' && SCALAR_TYPES.has(t))
    ) {
      out.anyOf = out.type.map(t => ({ type: t }))
      delete out.type
    }

    return out as T
  }

  return schema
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
  const parameters = canonicalizeUnions(await toJsonSchema(sparkCommandToolSchema))

  return [
    rawTool({
      name: 'builtIn_emitSparkCommand',
      description: 'Send a spark:command to one or more frontend-connected modules or sub-agents.',
      parameters,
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

import type { AddressInfo } from 'node:net'

import type { PortableProviderId } from '../../index'

import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'zod/v4/core'

import { getDefinedProvider } from '../../index'
import { getValidatorsOfProvider, validateProvider } from '../../validators'

const t = (key: string) => key

/** Models that the fixture server accepts. Agent Plan answers 404 `UnsupportedModel` for any other ID. */
const servedModels = ['doubao-seed-2.0-mini', 'glm-5.4']

const requestedModels: string[] = []

const server = createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.method !== 'POST' || request.url !== '/api/plan/v3/chat/completions') {
    response.writeHead(404).end()
    return
  }

  const { model } = await json(request) as { model: string }
  requestedModels.push(model)
  if (!servedModels.includes(model)) {
    response.writeHead(404).end(JSON.stringify({ error: { code: 'UnsupportedModel', message: `${model} is not supported by Agent Plan.` } }))
    return
  }

  response.setHeader('content-type', 'text/event-stream')
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
  response.end('data: [DONE]\n\n')
})

let baseUrl: string

beforeEach(async () => {
  requestedModels.length = 0
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/plan/v3`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

async function validateAgainstAgentPlan(id: PortableProviderId) {
  const definition = getDefinedProvider(id)
  if (!definition)
    throw new Error(`Provider definition "${id}" is not registered.`)

  const plan = await getValidatorsOfProvider({
    definition,
    config: { apiKey: 'test-key', baseUrl },
    schemaDefaults: {},
    contextOptions: { t },
  })
  const steps = await validateProvider(plan, { t })
  return steps.filter(step => step.status !== 'valid')
}

// https://github.com/moeru-ai/airi/issues/3432
//
// ROOT CAUSE:
//
// Agent Plan has no model list endpoint, and it rejects the Coding Plan model `ark-code-latest`.
// `openai-compatible` found no model for the chat check. `volcengine-coding-plan` sent `ark-code-latest`.
//
// We fixed this by adding a provider with a local catalog of Agent Plan chat models.
describe('volcengine agent plan validation (Issue #3432)', () => {
  it('fails for openai-compatible, because the endpoint lists no models', async () => {
    const failedSteps = await validateAgainstAgentPlan('openai-compatible')

    expect(failedSteps.map(step => step.id)).toEqual([
      'openai-compatible:check-chat-completions',
      'openai-compatible:check-model-list',
    ])
    expect(requestedModels).toEqual([])
  })

  it('fails for volcengine-coding-plan, because the endpoint rejects its first model', async () => {
    const failedSteps = await validateAgainstAgentPlan('volcengine-coding-plan')

    expect(failedSteps.map(step => step.id)).toEqual(['openai-compatible:check-chat-completions'])
    expect(failedSteps[0].reason).toContain('UnsupportedModel')
    expect(requestedModels).toEqual(['ark-code-latest'])
  })

  it('passes for volcengine-agent-plan and sends a bare model ID', async () => {
    expect(await validateAgainstAgentPlan('volcengine-agent-plan')).toEqual([])
    expect(requestedModels).toEqual(['doubao-seed-2.0-mini'])
  })
})

describe('volcengine agent plan definition', () => {
  it('uses the Agent Plan endpoint by default', async () => {
    const schema = await getDefinedProvider('volcengine-agent-plan')!.createProviderConfig({ t })

    expect(parse(schema, { apiKey: 'test-key' }).baseUrl).toBe('https://ark.cn-beijing.volces.com/api/plan/v3')
  })

  it('lists prefixed chat models and puts the retiring models last', async () => {
    const definition = getDefinedProvider('volcengine-agent-plan')!
    const config = { apiKey: 'test-key', baseUrl }
    const models = await definition.extraMethods!.listModels!(config, await definition.createProvider(config), { t })

    expect(models.every(model => model.id === `volcengine-agent-plan/${model.name}`)).toBe(true)
    expect(models.map(model => model.name)).not.toContain('ark-code-latest')

    const firstRetiring = models.findIndex(model => model.deprecated)
    expect(models.slice(firstRetiring)).toEqual(['deepseek-v4-flash', 'glm-5.3', 'kimi-k2.8-preview'].map(name => ({
      contextLength: 1024000,
      deprecated: true,
      description: 'settings.pages.providers.provider.volcengine-agent-plan.models.legacy.description',
      id: `volcengine-agent-plan/${name}`,
      name,
      provider: 'volcengine-agent-plan',
    })))
  })
})

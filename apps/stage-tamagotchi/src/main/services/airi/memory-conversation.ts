import type { FormationAdmission, FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { request as post } from 'node:http'
import { join } from 'node:path'

import { getTime } from 'date-fns'

import * as v from 'valibot'

const completion = v.object({
  model: v.literal('local-byte-chat'),
  choices: v.tuple([v.object({ finish_reason: v.literal('stop'), delta: v.object({ content: v.string() }) })]),
})

const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const receipt = v.object({ user: id })
const request = v.object({
  model: v.literal('local-byte-chat'),
  stream: v.literal(true),
  max_completion_tokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(8192))),
  messages: v.array(v.object({ role: v.string(), content: v.optional(v.unknown()) })),
  max_tokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(8192))),
})
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** The loopback adapter speaks a single complete Chat Completions frame. It cannot redirect a request. */
export function localChatProvider(port: number, adapter?: string) {
  if (adapter !== undefined && !/^[a-f0-9]{64}$/u.test(adapter))
    throw new Error('Invalid test adapter')
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Invalid local port')
  return (body: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (typeof body !== 'string' || Buffer.byteLength(body) > 131072)
      throw new Error('Invalid provider envelope')
    v.parse(request, JSON.parse(body))
    return new Promise<string>((resolve, reject) => {
      const call = post({
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        agent: false,
        headers: { ...(adapter ? { 'X-Memory-Test': adapter } : {}), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      }, (response) => {
        response.on('error', reject)
        response.setEncoding('utf8')
        let data = ''
        response.on('data', (part: string) => {
          data += part
          if (data.length > 32768)
            response.destroy(new Error('Provider response too large'))
        })
        response.on('end', () => {
          try {
            const frames = data.trim().split(/\r?\n\r?\n/u)
            if (response.statusCode !== 200 || !response.complete || frames.length !== 2 || !frames[0].startsWith('data: ') || frames[1] !== 'data: [DONE]')
              throw new Error('Incomplete provider response')
            resolve(v.parse(completion, JSON.parse(frames[0].slice(6))).choices[0].delta.content)
          }
          catch (error) {
            reject(error)
          }
        })
      })
      call.on('error', reject)
      call.end(body)
    })
  }
}

export interface ChatAttempt {
  generation: string
  user: string
  body: string
  text: string
}

interface Completion {
  user: string
  content: string
  reply: string
  at: number
  completed: number
}

/** Only a completed provider exchange can mint a receipt. The persistence hint consumes it once. */
export class ConversationJournal {
  readonly #scope: FormationScope
  readonly #directory: string
  #completion?: Completion
  #epoch = 0

  constructor(scope: FormationScope, directory: string) {
    this.#scope = structuredClone(scope)
    this.#directory = directory
  }

  invalidate() {
    this.#completion = undefined
    this.#epoch++
  }

  async exchange(input: ChatAttempt, signal: AbortSignal, prepare: (query: string, reserve: number) => Promise<string>, send: (body: string) => string | Promise<string>) {
    this.invalidate()
    const epoch = this.#epoch
    const at = getTime(new Date())
    const deadline = performance.now() + 150
    signal.throwIfAborted()
    if (!v.is(id, input.user) || typeof input.body !== 'string' || Buffer.byteLength(input.body) > 131072)
      throw new Error('Invalid chat request')
    const wire = v.parse(request, JSON.parse(input.body))
    const last = wire.messages.at(-1)
    const content = input.text
    const projected = typeof last?.content === 'string' ? last.content.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /u, '') : ''
    if (last?.role !== 'user' || typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 4096
      || (projected !== content && !projected.startsWith(`${content}\n[Context]\n`))) {
      return send(input.body)
    }
    const reserve = Math.max(wire.max_tokens ?? 0, wire.max_completion_tokens ?? 0) || 8192
    const body = await prepare(content, reserve).catch(() => input.body)
    signal.throwIfAborted()
    if (epoch !== this.#epoch)
      throw new Error('Expired conversation')
    // The local byte model consumes the entire UTF-8 envelope, including tool schemas.
    const size = Buffer.byteLength(body)
    const base = Buffer.byteLength(input.body)
    const room = 131072 - reserve - base
    if (room < 0)
      throw new Error('Chat exceeds provider capacity')
    const reply = await send(performance.now() < deadline && size >= base && size - base <= Math.min(2048, Math.floor(room / 5)) ? body : input.body)
    signal.throwIfAborted()
    if (epoch !== this.#epoch || Buffer.byteLength(reply) > reserve)
      throw new Error('Invalid provider completion')
    this.#completion = { user: input.user, content, reply, at, completed: getTime(new Date()) }
    return reply
  }

  /** The worker may be down. Keep the operation until it acknowledges suppression. */
  async retire(ids: string[]) {
    this.invalidate()
    const messages = await this.sources(ids)
    if (!messages.length)
      return
    const file = join(this.#directory, `pending-${randomUUID()}`)
    await writeFile(file, JSON.stringify(messages), { flag: 'wx', flush: true, mode: 0o600 })
  }

  async reconcile(remove: (messages: string[]) => Promise<void>) {
    let files
    try {
      files = await readdir(this.#directory)
    }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return
      throw error
    }
    for (const name of files.filter(name => name.startsWith('pending-'))) {
      const file = join(this.#directory, name)
      const messages = v.parse(v.pipe(v.array(id), v.minLength(1), v.maxLength(64)), JSON.parse(await readFile(file, 'utf8')))
      await remove(messages)
      await unlink(file)
    }
  }

  async sources(ids: string[]) {
    const messages = new Set<string>()
    for (const id of ids) {
      try {
        const source = await readFile(join(this.#directory, digest(id)), 'utf8')
        const { user } = v.parse(receipt, JSON.parse(source))
        messages.add(user)
      }
      catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT')
          throw error
      }
    }
    return [...messages]
  }

  async commit(user: string, assistant: string, reply: string): Promise<FormationAdmission | undefined> {
    const turn = this.#completion
    if (!turn || turn.user !== user || turn.reply !== reply || !v.is(id, assistant) || assistant === user)
      return
    this.#completion = undefined
    return this.record(user, assistant, turn)
  }

  async record(user: string, assistant: string, turn: Completion) {
    const epoch = this.#epoch
    const { content, at, completed, reply } = turn
    const event: FormationAdmission['event'] = {
      scope: this.#scope,
      authorizationEpoch: 1,
      consentEpoch: 1,
      version: 'airi-formation/1',
      operation: randomUUID(),
      turn: user,
      completion: 'committed',
      mode: 'durable',
      classification: 'ordinary',
      intent: 'observe',
      userMessage: { id: user, revision: 1, at, contentRef: user, sha256: digest(content) },
      assistantMessage: { id: assistant, revision: 1, at: completed },
    }
    await mkdir(this.#directory, { recursive: true })
    if (this.#epoch !== epoch)
      return
    const record = JSON.stringify({ user, event, response: digest(reply) })
    for (const key of [user, assistant])
      await writeFile(join(this.#directory, digest(key)), record, { flag: 'wx', flush: true, mode: 0o600 })
    if (this.#epoch === epoch)
      return { content, event }
  }
}

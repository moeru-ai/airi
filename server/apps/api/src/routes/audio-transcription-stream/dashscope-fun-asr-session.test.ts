import type { AddressInfo } from 'node:net'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { createDashScopeFunAsrStreamResponse, joinSentences } from './dashscope-fun-asr-session'

interface MockFunAsr {
  url: string
  authorization: () => string | undefined
  textFrames: string[]
  binaryFrames: Buffer[]
  close: () => Promise<void>
}

type Behavior = 'success' | 'fail' | 'close_early' | 'close_normal_before_finished'

async function startMockFunAsr(behavior: Behavior = 'success'): Promise<MockFunAsr> {
  const textFrames: string[] = []
  const binaryFrames: Buffer[] = []
  let authorization: string | undefined
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })

  wss.on('connection', (ws, request) => {
    authorization = request.headers.authorization
    if (behavior === 'close_early') {
      ws.close(1011, 'upstream_down')
      return
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        binaryFrames.push(Buffer.from(data as Buffer))
        return
      }
      const text = data.toString()
      textFrames.push(text)
      const message = JSON.parse(text) as { header: { action: string, task_id: string } }
      const taskId = message.header.task_id
      if (message.header.action === 'run-task') {
        if (behavior === 'fail') {
          ws.send(JSON.stringify({ header: { event: 'task-failed', task_id: taskId, error_code: 'InvalidParameter', error_message: 'bad model' }, payload: {} }))
          return
        }
        ws.send(JSON.stringify({ header: { event: 'task-started', task_id: taskId }, payload: {} }))
      }
      if (message.header.action === 'finish-task') {
        if (behavior === 'close_normal_before_finished') {
          ws.close(1000, 'truncated')
          return
        }
        const sentence = (id: number, text: string, end: boolean, heartbeat = false) => JSON.stringify({
          header: { event: 'result-generated', task_id: taskId },
          payload: { output: { sentence: { sentence_id: id, text, sentence_end: end, heartbeat, begin_time: 100, end_time: end ? 900 : null } } },
        })
        ws.send(sentence(1, '你好', false))
        ws.send(sentence(0, '', false, true))
        ws.send(sentence(1, '你好呀。', true))
        ws.send(sentence(2, '今天', false))
        ws.send(JSON.stringify({ header: { event: 'task-finished', task_id: taskId }, payload: {} }))
      }
    })
  })

  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo

  return {
    url: `ws://127.0.0.1:${port}`,
    authorization: () => authorization,
    textFrames,
    binaryFrames,
    async close() {
      wss.close()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    },
  }
}

function streamOf(chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(chunk)
      controller.close()
    },
  })
}

function sseEvents(body: string) {
  return body.split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /, '')) as { type: string, text?: string, isFinal?: boolean })
}

describe('createDashScopeFunAsrStreamResponse', () => {
  let upstream: MockFunAsr | undefined

  afterEach(async () => {
    await upstream?.close()
    upstream = undefined
  })

  /**
   * @example
   * createDashScopeFunAsrStreamResponse({ audioStream, credentials })
   */
  it('sends run-task, batches PCM into frames, and returns snapshots of the whole transcript', async () => {
    upstream = await startMockFunAsr()
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(256).fill(1))

    const response = createDashScopeFunAsrStreamResponse({
      audioStream: streamOf(chunks),
      credentials: { apiKey: 'sk-test', model: 'fun-asr-realtime', websocketURL: upstream.url, maxSentenceSilenceMs: 400 },
    })
    const events = sseEvents(await response.text())

    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(upstream.authorization()).toBe('Bearer sk-test')

    const runTask = JSON.parse(upstream.textFrames[0])
    expect(runTask.header).toMatchObject({ action: 'run-task', streaming: 'duplex' })
    expect(runTask.payload).toMatchObject({ model: 'fun-asr-realtime', parameters: { format: 'pcm', sample_rate: 16000, max_sentence_silence: 400 } })
    expect(JSON.parse(upstream.textFrames[1]).header.action).toBe('finish-task')

    // 2560 bytes in 256-byte chunks: one 1792-byte frame at the 1600-byte threshold, then the 768-byte rest.
    expect(upstream.binaryFrames.map(frame => frame.length)).toEqual([1792, 768])

    expect(events).toEqual([
      expect.objectContaining({ type: 'transcript.text.snapshot', text: '你好', isFinal: false }),
      expect.objectContaining({ type: 'transcript.text.snapshot', text: '你好呀。', isFinal: true }),
      expect.objectContaining({ type: 'transcript.text.snapshot', text: '你好呀。\n今天', isFinal: false }),
      { type: 'transcript.text.done', delta: '' },
    ])
  })

  it('records the audio seconds sent upstream and closes the voice session once', async () => {
    upstream = await startMockFunAsr()
    const release = vi.fn()
    const voiceUsage = {
      openSession: vi.fn(() => release),
      recordUsage: vi.fn(async () => {}),
    }

    const response = createDashScopeFunAsrStreamResponse({
      // 64000 bytes of PCM16 at 16 kHz mono is 2 seconds.
      audioStream: streamOf(Array.from({ length: 4 }, () => new Uint8Array(16000))),
      credentials: { apiKey: 'sk-test', model: 'fun-asr-realtime', websocketURL: upstream.url, maxSentenceSilenceMs: 400 },
      voiceUsage: voiceUsage as never,
    })
    await response.text()

    expect(voiceUsage.openSession).toHaveBeenCalledWith({ kind: 'asr', model: 'fun-asr-realtime', stream: true })
    expect(release).toHaveBeenCalledTimes(1)
    expect(voiceUsage.recordUsage).toHaveBeenCalledTimes(1)
    expect(voiceUsage.recordUsage).toHaveBeenCalledWith({
      kind: 'asr',
      provider: 'dashscope-fun-asr',
      model: 'fun-asr-realtime',
      stream: true,
      audioSeconds: 2,
    })
  })

  it('errors the response stream when the task fails', async () => {
    upstream = await startMockFunAsr('fail')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createDashScopeFunAsrStreamResponse({
      audioStream: streamOf([new Uint8Array(320)]),
      credentials: { apiKey: 'sk-test', model: 'bad', websocketURL: upstream.url, maxSentenceSilenceMs: 400 },
      genAi,
    })

    await expect(response.text()).rejects.toThrow('Fun-ASR task failed: InvalidParameter bad model')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'dashscope-fun-asr',
      'gen_ai.request.model': 'bad',
      'http.response.status_code': 502,
      'error.type': 'task_failed',
    })
  })

  it('records 502 upstream_closed_early when the upstream socket drops before task-started', async () => {
    upstream = await startMockFunAsr('close_early')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createDashScopeFunAsrStreamResponse({
      audioStream: streamOf([new Uint8Array(320)]),
      credentials: { apiKey: 'sk-test', model: 'fun-asr-realtime', websocketURL: upstream.url, maxSentenceSilenceMs: 400 },
      genAi,
    })

    await expect(response.text()).rejects.toThrow('Fun-ASR upstream closed early with code 1011')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'dashscope-fun-asr',
      'http.response.status_code': 502,
      'error.type': 'upstream_closed_early',
    })
  })

  it('records 502 upstream_closed_early when Fun-ASR closes with 1000 before task-finished', async () => {
    upstream = await startMockFunAsr('close_normal_before_finished')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createDashScopeFunAsrStreamResponse({
      audioStream: streamOf([new Uint8Array(320)]),
      credentials: { apiKey: 'sk-test', model: 'fun-asr-realtime', websocketURL: upstream.url, maxSentenceSilenceMs: 400 },
      genAi,
    })

    await expect(response.text()).rejects.toThrow('Fun-ASR upstream closed early with code 1000')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'dashscope-fun-asr',
      'http.response.status_code': 502,
      'error.type': 'upstream_closed_early',
    })
  })
})

describe('joinSentences', () => {
  it('orders sentences by id and drops empty ones', () => {
    expect(joinSentences(new Map([[2, ' b '], [1, 'a'], [3, '']]))).toBe('a\nb')
  })
})

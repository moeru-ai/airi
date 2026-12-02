import type { AddressInfo } from 'node:net'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { createAliyunNlsStreamResponse } from './session'

interface MockAliyunUpstream {
  url: string
  receivedTextFrames: string[]
  receivedBinaryFrames: Buffer[]
  activeConnections: () => number
  close: () => Promise<void>
}

async function startMockAliyunUpstream(behavior: 'success' | 'task_failed' | 'close_normal_early' | 'malformed_then_success' = 'success'): Promise<MockAliyunUpstream> {
  const receivedTextFrames: string[] = []
  const receivedBinaryFrames: Buffer[] = []
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })

  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        receivedBinaryFrames.push(Buffer.from(data as Buffer))
        return
      }

      const text = data.toString()
      receivedTextFrames.push(text)
      const parsed = JSON.parse(text) as { header?: { name?: string } }
      if (parsed.header?.name === 'StartTranscription') {
        if (behavior === 'task_failed') {
          ws.send(JSON.stringify({
            header: { name: 'TaskFailed', status: 40000001, status_text: 'Invalid token' },
          }))
          return
        }
        if (behavior === 'malformed_then_success') {
          ws.send('not-json')
          ws.send(JSON.stringify({
            header: { name: 'TaskFailed', status: 'not-a-number', status_text: { nested: true } },
          }))
        }
        ws.send(JSON.stringify({
          header: { name: 'TranscriptionStarted' },
          payload: { session_id: 'mock-session' },
        }))
      }
      if (parsed.header?.name === 'StopTranscription') {
        if (behavior === 'close_normal_early') {
          ws.close(1000, 'truncated')
          return
        }
        ws.send(JSON.stringify({
          header: { name: 'SentenceEnd' },
          payload: { result: 'hello airi' },
        }))
        ws.send(JSON.stringify({
          header: { name: 'TranscriptionCompleted' },
        }))
      }
    })
  })

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', resolve)
  })

  const { port } = httpServer.address() as AddressInfo

  return {
    url: `ws://127.0.0.1:${port}`,
    receivedTextFrames,
    receivedBinaryFrames,
    activeConnections: () => wss.clients.size,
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

async function readText(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done)
      break
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return text
}

describe('createAliyunNlsStreamResponse', () => {
  let upstream: MockAliyunUpstream | undefined

  afterEach(async () => {
    await upstream?.close()
    upstream = undefined
  })

  /**
   * @example
   * createAliyunNlsStreamResponse({ audioStream, credentials })
   */
  it('bridges client audio chunks to Aliyun NLS and emits SSE transcript deltas', async () => {
    upstream = await startMockAliyunUpstream()

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2]), Buffer.from([3, 4])]),
      credentials: {
        accessKeyId: 'ak',
        accessKeySecret: 'secret',
        appKey: 'app',
        region: 'cn-shanghai',
      },
      createToken: async () => ({ token: 'mock-token', expiresAt: Date.now() + 3600_000 }),
      websocketBaseURL: upstream.url,
    })

    const body = await readText(response.body!)

    expect(body).toContain('data: {"delta":"hello airi\\n","type":"transcript.text.delta"}')
    expect(body).toContain('data: {"delta":"","type":"transcript.text.done"}')
    expect(upstream.receivedBinaryFrames).toEqual([
      Buffer.from([1, 2]),
      Buffer.from([3, 4]),
    ])

    const startFrame = JSON.parse(upstream.receivedTextFrames[0]) as {
      header: { appkey: string, name: string }
      payload: { format: string, sample_rate: number, enable_intermediate_result: boolean }
    }
    expect(startFrame.header.appkey).toBe('app')
    expect(startFrame.header.name).toBe('StartTranscription')
    expect(startFrame.payload.format).toBe('pcm')
    expect(startFrame.payload.sample_rate).toBe(16000)
    expect(startFrame.payload.enable_intermediate_result).toBe(true)

    const stopFrame = JSON.parse(upstream.receivedTextFrames.at(-1)!) as { header: { name: string } }
    expect(stopFrame.header.name).toBe('StopTranscription')
  })

  // ROOT CAUSE:
  //
  // Canceling the browser response did not close the Aliyun socket or the input
  // reader. A disabled microphone could therefore leave a billed upstream
  // connection alive until its own timeout.
  it('releases the upstream socket and audio reader when the client cancels', async () => {
    upstream = await startMockAliyunUpstream()
    const cancelInput = vi.fn()
    const audioStream = new ReadableStream<Uint8Array>({ cancel: cancelInput })
    const response = createAliyunNlsStreamResponse({
      audioStream,
      credentials: {
        accessKeyId: 'ak',
        accessKeySecret: 'secret',
        appKey: 'app',
        region: 'cn-shanghai',
      },
      createToken: async () => ({ token: 'mock-token', expiresAt: Date.now() + 3600_000 }),
      websocketBaseURL: upstream.url,
    })

    await vi.waitFor(() => expect(upstream?.receivedTextFrames).toHaveLength(1))
    await response.body!.getReader().cancel()

    await vi.waitFor(() => expect(upstream?.activeConnections()).toBe(0))
    expect(cancelInput).toHaveBeenCalledOnce()
  })

  it('records 200 ASR operation metrics on completion and 499 on client cancel', async () => {
    upstream = await startMockAliyunUpstream()
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2])]),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      token: { token: 'pre-acquired-token', expiresAt: Date.now() + 3600_000 },
      websocketBaseURL: upstream.url,
      genAi,
      modelName: 'aliyun/asr-primary',
    })
    await readText(response.body!)

    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'aliyun-nls',
      'gen_ai.request.model': 'aliyun/asr-primary',
      'http.response.status_code': 200,
    })

    const cancelResponse = createAliyunNlsStreamResponse({
      audioStream: new ReadableStream<Uint8Array>(),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      token: { token: 'pre-acquired-token', expiresAt: Date.now() + 3600_000 },
      websocketBaseURL: upstream.url,
      genAi,
      modelName: 'aliyun/asr-primary',
    })
    await cancelResponse.body!.getReader().cancel()

    expect(record).toHaveBeenCalledTimes(2)
    expect(record.mock.calls[1][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'aliyun-nls',
      'http.response.status_code': 499,
      'error.type': 'client_cancelled',
    })
  })

  it('records 502 task_failed when Aliyun NLS emits TaskFailed', async () => {
    upstream = await startMockAliyunUpstream('task_failed')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2])]),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      token: { token: 'bad-token', expiresAt: Date.now() + 3600_000 },
      websocketBaseURL: upstream.url,
      genAi,
    })

    await expect(readText(response.body!)).rejects.toThrow('Aliyun NLS task failed: Invalid token')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'aliyun-nls',
      'http.response.status_code': 502,
      'error.type': 'task_failed',
    })
  })

  it('records 502 token_error when createToken rejects inside the stream', async () => {
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2])]),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      createToken: async () => {
        throw new Error('nls-meta unreachable')
      },
      genAi,
    })

    await expect(readText(response.body!)).rejects.toThrow('nls-meta unreachable')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'aliyun-nls',
      'http.response.status_code': 502,
      'error.type': 'token_error',
    })
  })

  it('ignores malformed server frames and completes when valid events follow', async () => {
    upstream = await startMockAliyunUpstream('malformed_then_success')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2])]),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      token: { token: 'ok-token', expiresAt: Date.now() + 3600_000 },
      websocketBaseURL: upstream.url,
      genAi,
    })

    const body = await readText(response.body!)
    expect(body).toContain('data: {"delta":"hello airi\\n","type":"transcript.text.delta"}')
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'http.response.status_code': 200,
    })
  })

  it('records 502 upstream_closed_early when Aliyun NLS closes with 1000 before TranscriptionCompleted', async () => {
    upstream = await startMockAliyunUpstream('close_normal_early')
    const record = vi.fn()
    const genAi = { operationDuration: { record } }

    const response = createAliyunNlsStreamResponse({
      audioStream: streamOf([Buffer.from([1, 2])]),
      credentials: { accessKeyId: 'ak', accessKeySecret: 'secret', appKey: 'app', region: 'cn-shanghai' },
      token: { token: 'ok-token', expiresAt: Date.now() + 3600_000 },
      websocketBaseURL: upstream.url,
      genAi,
    })

    await readText(response.body!)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][1]).toMatchObject({
      'airi.gen_ai.operation.kind': 'asr',
      'gen_ai.provider.name': 'aliyun-nls',
      'http.response.status_code': 502,
      'error.type': 'upstream_closed_early',
    })
  })
})

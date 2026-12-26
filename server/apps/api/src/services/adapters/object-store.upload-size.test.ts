import type { IncomingHttpHeaders } from 'node:http'

import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

import { addMinutes } from 'date-fns'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createUploadSessionService } from '../domain/upload-sessions'
import { createS3ObjectStore } from './object-store'

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key: string | Buffer, value: string) {
  return createHmac('sha256', key).update(value).digest()
}

function encode(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Independent AWS SigV4 canonical request verifier, with synthetic credentials. */
function validSignature(url: URL, headers: IncomingHttpHeaders) {
  const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders') ?? ''
  const names = signedHeaders.split(';')
  const canonicalHeaders = names.map((name) => {
    const value = headers[name]
    return `${name}:${String(Array.isArray(value) ? value.join(',') : value ?? '').trim().replace(/\s+/g, ' ')}\n`
  }).join('')
  const query = [...url.searchParams].filter(([name]) => name !== 'X-Amz-Signature').map(([name, value]) => [encode(name), encode(value)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0).map(([name, value]) => `${name}=${value}`).join('&')
  const canonical = ['PUT', url.pathname, query, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n')
  const scope = (url.searchParams.get('X-Amz-Credential') ?? '').split('/').slice(1)
  if (scope.length !== 4)
    return false
  const signingKey = hmac(hmac(hmac(hmac('AWS4test-secret', scope[0]), scope[1]), scope[2]), scope[3])
  const stringToSign = ['AWS4-HMAC-SHA256', url.searchParams.get('X-Amz-Date'), scope.join('/'), digest(canonical)].join('\n')
  return hmac(signingKey, stringToSign).toString('hex') === url.searchParams.get('X-Amz-Signature')
}

afterEach(() => vi.unstubAllEnvs())

describe('codex Security exact upload admission', () => {
  // ROOT CAUSE: A caller chose a large body's checksum while reserving one byte.
  // Exact length now changes the signed canonical request before any stored write.
  it('rejects oversized and chunked uploads before storage, and accepts the exact body', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-access')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret')
    vi.stubEnv('AWS_SESSION_TOKEN', undefined)
    const objects = new Map<string, Buffer>()
    let dispatches = 0
    let writes = 0
    const server = createServer(async (request, response) => {
      dispatches++
      const url = new URL(request.url!, `http://${request.headers.host}`)
      if (!validSignature(url, request.headers)) {
        request.resume()
        response.writeHead(403).end('SignatureDoesNotMatch')
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request)
        chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      if (body.length !== Number(request.headers['content-length'])) {
        response.writeHead(400).end()
        return
      }
      const expectedChecksum = request.headers['x-amz-checksum-sha256']
      if (typeof expectedChecksum !== 'string' || createHash('sha256').update(body).digest('base64') !== expectedChecksum) {
        response.writeHead(400).end('BadDigest')
        return
      }
      writes++
      objects.set(url.pathname, body)
      response.writeHead(200).end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Expected a fixture TCP listener')
    const store = createS3ObjectStore({ S3_BUCKET: 'fixture', S3_REGION: 'us-east-1', S3_ENDPOINT: `http://127.0.0.1:${address.port}`, S3_FORCE_PATH_STYLE: true })
    try {
      const body = Buffer.from('larger chosen payload')
      const session = { id: 'fixture-upload', ownerId: 'owner', purpose: 'display-model', subjectId: 'model', requestId: 'request', objectKey: 'model', contentType: 'application/octet-stream', expectedSize: 1, expectedSha256: digest(body), status: 'pending' as const, expiresAt: addMinutes(new Date(), 1), createdAt: new Date(), completedAt: null }
      const uploads = createUploadSessionService(store)
      const target = await uploads.createTarget(session)
      const oversized = await fetch(target.url, { method: 'PUT', headers: target.headers, body })
      expect(oversized.status).toBe(403)
      await oversized.text()
      expect(writes).toBe(0)
      expect(objects.size).toBe(0)
      const streamed = await fetch(target.url, {
        method: 'PUT',
        headers: target.headers,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(body)
            controller.close()
          },
        }),
        duplex: 'half',
      })
      expect(streamed.status).toBe(403)
      await streamed.text()
      expect(writes).toBe(0)
      const exact = await uploads.createTarget({ ...session, expectedSize: body.length })
      const sameSizeWrongBody = await fetch(exact.url, {
        method: 'PUT',
        headers: exact.headers,
        body: Buffer.alloc(body.length, 0x78),
      })
      expect(sameSizeWrongBody.status).toBe(400)
      await sameSizeWrongBody.text()
      expect(writes).toBe(0)
      expect(objects.size).toBe(0)

      const accepted = await fetch(exact.url, { method: 'PUT', headers: exact.headers, body })
      expect(accepted.status).toBe(200)
      await accepted.text()
      expect(dispatches).toBe(4)
      expect(writes).toBe(1)
      expect(objects.get('/fixture/model')).toEqual(body)
      console.info(JSON.stringify({ fixture: 'independent-sigv4-receiver', oversized: oversized.status, chunked: streamed.status, checksumMismatch: sameSizeWrongBody.status, accepted: accepted.status, dispatches, writes, storedBytes: body.length }))
    }
    finally {
      store.dispose()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})

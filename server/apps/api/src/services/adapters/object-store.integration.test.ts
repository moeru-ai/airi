import process from 'node:process'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

import { CreateBucketCommand, DeleteBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { addSeconds, subMinutes } from 'date-fns'
import { parse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { createS3ObjectStore } from './object-store'
import { S3EnvironmentSchema } from './s3-config'

describe.skipIf(!process.env.TEST_S3_ENDPOINT)('s3-compatible server integration', () => {
  it('uploads, signs, downloads, inspects, and deletes objects in an isolated bucket', async () => {
    const config = parse(S3EnvironmentSchema, {
      S3_BUCKET: `airi-s3-test-${randomUUID()}`,
      S3_REGION: 'us-east-1',
      S3_ENDPOINT: process.env.TEST_S3_ENDPOINT,
      S3_FORCE_PATH_STYLE: 'true',
    })
    const admin = new S3Client({
      region: config.S3_REGION,
      endpoint: config.S3_ENDPOINT,
      forcePathStyle: true,
    })
    const store = createS3ObjectStore(config)
    const objectKey = 'audio/test sample.wav'
    let bucketCreated = false
    try {
      await admin.send(new CreateBucketCommand({ Bucket: config.S3_BUCKET }))
      bucketCreated = true
      await store.putObject({ Key: objectKey, Body: 'server upload', ContentType: 'audio/wav', Metadata: { source: 'server' } })
      const original = await store.getObject(objectKey)
      expect(await original.Body!.transformToString()).toBe('server upload')

      const body = 'direct upload'
      const input = { Key: objectKey, ContentLength: Buffer.byteLength(body), ContentType: 'audio/wav', Metadata: { source: 'browser' } }
      const target = await store.createUploadTarget(input)
      const tampered = await fetch(target.url, { method: 'PUT', headers: { ...target.headers, 'content-type': 'text/plain' }, body })
      expect(tampered.status).toBe(403)
      await tampered.text()

      const wrongLength = await fetch(target.url, { method: 'PUT', headers: target.headers, body: `${body}!` })
      expect(wrongLength.status).toBe(403)
      await wrongLength.text()

      const signingDate = subMinutes(new Date(), 1)
      const expiredTarget = await store.createUploadTarget(input, {
        signingDate,
        expiresAt: addSeconds(signingDate, 30),
      })
      const expired = await fetch(expiredTarget.url, { method: 'PUT', headers: expiredTarget.headers, body })
      expect(expired.status).toBe(403)
      await expired.text()

      const upload = await fetch(target.url, { method: 'PUT', headers: target.headers, body })
      expect(upload.status).toBe(200)
      await upload.text()
      const info = await store.inspectObject(objectKey)
      expect(info.ContentLength).toBe(input.ContentLength)
      expect(info.ContentType).toBe('audio/wav')
      expect(info.Metadata).toEqual({ source: 'browser' })
      const download = await fetch(await store.createDownloadUrl(objectKey))
      expect(download.status).toBe(200)
      expect(await download.text()).toBe(body)
      await store.deleteObject(objectKey)
      await expect(store.inspectObject(objectKey)).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
    }
    finally {
      try {
        if (bucketCreated) {
          await store.deleteObject(objectKey)
          await admin.send(new DeleteBucketCommand({ Bucket: config.S3_BUCKET }))
        }
      }
      finally {
        store.dispose()
        admin.destroy()
      }
    }
  })
  // Direct uploads depend on this contract. A provider that fails here cannot protect ready bytes.
  it('rejects wrong bytes and a second write to the same key', async () => {
    const config = parse(S3EnvironmentSchema, {
      S3_BUCKET: `airi-s3-test-${randomUUID()}`,
      S3_REGION: 'us-east-1',
      S3_ENDPOINT: process.env.TEST_S3_ENDPOINT,
      S3_FORCE_PATH_STYLE: 'true',
    })
    const admin = new S3Client({ region: config.S3_REGION, endpoint: config.S3_ENDPOINT, forcePathStyle: true })
    const store = createS3ObjectStore(config)
    const objectKey = 'models/write-once'
    const body = 'model bytes'
    const checksum = createHash('sha256').update(body).digest('base64')
    let bucketCreated = false
    try {
      await admin.send(new CreateBucketCommand({ Bucket: config.S3_BUCKET }))
      bucketCreated = true
      const target = await store.createUploadTarget({ Key: objectKey, ContentLength: Buffer.byteLength(body), ChecksumSHA256: checksum, IfNoneMatch: '*' })

      const wrong = await fetch(target.url, { method: 'PUT', headers: target.headers, body: 'other bytes' })
      await wrong.text()
      expect(wrong.status).toBe(400)
      await expect(store.inspectObject(objectKey)).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })

      const first = await fetch(target.url, { method: 'PUT', headers: target.headers, body })
      await first.text()
      expect(first.status).toBe(200)
      expect((await store.inspectObject(objectKey)).ChecksumSHA256).toBe(checksum)

      const second = await fetch(target.url, { method: 'PUT', headers: target.headers, body })
      await second.text()
      expect(second.status).toBe(412)

      const ranged = await store.getObject(objectKey, 'bytes=0-4')
      expect(await ranged.Body!.transformToString()).toBe('model')
    }
    finally {
      try {
        if (bucketCreated) {
          await store.deleteObject(objectKey)
          await admin.send(new DeleteBucketCommand({ Bucket: config.S3_BUCKET }))
        }
      }
      finally {
        store.dispose()
        admin.destroy()
      }
    }
  })
})

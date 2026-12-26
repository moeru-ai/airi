import type { ObjectStore } from '../adapters/object-store'

import { Buffer } from 'node:buffer'

/** Signs a write-once PUT for the stored upload metadata. */
export function signWriteOnceUpload(
  store: Pick<ObjectStore, 'createUploadTarget'>,
  upload: { objectKey: string, contentType: string, contentLength: number, sha256: string },
  options?: Parameters<ObjectStore['createUploadTarget']>[1],
) {
  return store.createUploadTarget({
    Key: upload.objectKey,
    ContentType: upload.contentType,
    ContentLength: upload.contentLength,
    ChecksumSHA256: Buffer.from(upload.sha256, 'hex').toString('base64'),
    IfNoneMatch: '*',
  }, options)
}

export function uploadedObjectMismatch(
  object: Awaited<ReturnType<ObjectStore['inspectObject']>>,
  expectedSize: number,
  expectedSha256: string,
  expectedContentType?: string,
) {
  if (object.ContentLength !== expectedSize)
    return 'The uploaded size does not match'
  if (object.ChecksumSHA256 !== Buffer.from(expectedSha256, 'hex').toString('base64'))
    return 'The uploaded checksum does not match'
  if (expectedContentType !== undefined && object.ContentType !== expectedContentType)
    return 'The uploaded content type does not match'
}

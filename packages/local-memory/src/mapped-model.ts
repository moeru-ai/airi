import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

const invalidHandle = 0xFFFFFFFFFFFFFFFFn
const genericRead = 0x80000000
const fileShareRead = 1
const openExisting = 3
const sequentialScan = 0x08000000
const readOnly = 2
const mapRead = 4

/** Verify and map the same locked file. Keep the view alive until ORT releases the session. */
export async function openMappedModel(path: string, size: number, digest: string, verified: () => void) {
  const { dlopen, getRawPointer, toBuffer } = await import('node:ffi')
  const { lib, functions } = dlopen('kernel32.dll', {
    CreateFileW: { arguments: ['pointer', 'uint32', 'uint32', 'pointer', 'uint32', 'uint32', 'pointer'], return: 'pointer' },
    ReadFile: { arguments: ['pointer', 'pointer', 'uint32', 'pointer', 'pointer'], return: 'int32' },
    CreateFileMappingW: { arguments: ['pointer', 'pointer', 'uint32', 'uint32', 'uint32', 'pointer'], return: 'pointer' },
    MapViewOfFile: { arguments: ['pointer', 'uint32', 'uint32', 'uint32', 'uint64'], return: 'pointer' },
    UnmapViewOfFile: { arguments: ['pointer'], return: 'int32' },
    CloseHandle: { arguments: ['pointer'], return: 'int32' },
  })
  let file: bigint | null = null
  let mapping: bigint | null = null
  let address: bigint | null = null
  function close() {
    if (address)
      functions.UnmapViewOfFile(address)
    if (mapping)
      functions.CloseHandle(mapping)
    if (file && file !== invalidHandle)
      functions.CloseHandle(file)
    lib.close()
  }

  try {
    file = functions.CreateFileW(Buffer.from(`${path}\0`, 'utf16le'), genericRead, fileShareRead, 0n, openExisting, sequentialScan, 0n)
    if (!file || file === invalidHandle)
      throw new Error('embedding-model-open-failed')
    const hash = createHash('sha256')
    const chunk = Buffer.alloc(256 * 1024)
    const bytesRead = Buffer.alloc(4)
    let length = 0
    for (;;) {
      if (!functions.ReadFile(file, chunk, chunk.length, bytesRead, 0n))
        throw new Error('embedding-model-read-failed')
      const count = bytesRead.readUInt32LE()
      if (!count)
        break
      length += count
      if (length > size)
        throw new Error('embedding-asset-mismatch')
      hash.update(chunk.subarray(0, count))
    }
    if (length !== size || hash.digest('hex') !== digest)
      throw new Error('embedding-asset-mismatch')
    verified()

    mapping = functions.CreateFileMappingW(file, 0n, readOnly, 0, 0, 0n)
    if (!mapping)
      throw new Error('embedding-model-mapping-failed')
    address = functions.MapViewOfFile(mapping, mapRead, 0, 0, BigInt(size))
    if (!address)
      throw new Error('embedding-model-view-failed')
    const bytes = toBuffer(address, size, false)
    if (getRawPointer(bytes) !== address)
      throw new Error('embedding-model-view-copied')
    return { bytes, close }
  }
  catch (error) {
    close()
    throw error
  }
}

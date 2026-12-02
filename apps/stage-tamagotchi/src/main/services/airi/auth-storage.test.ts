import { Buffer } from 'node:buffer'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { AuthCredentialStorage } from './auth-storage'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (text: string) => Buffer.from(text, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8'),
  },
}))

describe('authCredentialStorage', () => {
  const dirs: string[] = []

  function tempFilePath() {
    const dir = mkdtempSync(join(tmpdir(), 'airi-auth-storage-'))
    dirs.push(dir)
    return join(dir, 'auth-credentials.bin')
  }

  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  it('encrypts and decrypts credentials when safeStorage is available', () => {
    const filePath = tempFilePath()
    const cipher = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
    }
    const storage = new AuthCredentialStorage(filePath, cipher)
    const creds = {
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      idToken: 'id-1',
      oidcClientId: 'airi-stage-electron',
      tokenExpiry: 1_800_000_000_000,
    }

    storage.save(creds)
    const rawOnDisk = readFileSync(filePath, 'utf8')
    expect(rawOnDisk).not.toContain('rt-1')
    expect(storage.load()).toEqual(creds)

    storage.clear()
    expect(storage.load()).toBeNull()
  })

  it('falls back to 0600 file storage when safeStorage is unavailable', () => {
    const filePath = tempFilePath()
    const cipher = {
      isEncryptionAvailable: () => false,
      encryptString: vi.fn(),
      decryptString: vi.fn(),
    }
    const storage = new AuthCredentialStorage(filePath, cipher)
    const creds = {
      accessToken: 'at-2',
      refreshToken: 'rt-2',
      idToken: null,
      oidcClientId: 'airi-stage-electron',
      tokenExpiry: null,
    }

    storage.save(creds)
    expect(cipher.encryptString).not.toHaveBeenCalled()
    expect(storage.load()).toEqual(creds)
  })

  it('returns null on corrupted or undecryptable credential files', () => {
    const filePath = tempFilePath()
    writeFileSync(filePath, '{not-json', 'utf8')
    const storage = new AuthCredentialStorage(filePath, {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    })
    expect(storage.load()).toBeNull()
  })
})

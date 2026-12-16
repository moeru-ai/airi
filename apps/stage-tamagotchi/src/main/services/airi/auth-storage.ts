import type { InferOutput } from 'valibot'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { useLogg } from '@guiiai/logg'
import { errorMessageFrom } from '@moeru/std'
import { safeStorage } from 'electron'
import { boolean, literal, nullable, number, object, safeParse, string } from 'valibot'

const log = useLogg('auth-storage').useGlobalConfig()

export const AuthStoredCredentialsSchema = object({
  accessToken: nullable(string()),
  refreshToken: nullable(string()),
  idToken: nullable(string()),
  oidcClientId: nullable(string()),
  tokenExpiry: nullable(number()),
})

export type AuthStoredCredentials = InferOutput<typeof AuthStoredCredentialsSchema>

const StoredEnvelopeSchema = object({
  version: literal(1),
  encrypted: boolean(),
  payload: string(),
})

export interface SafeStorageCipher {
  isEncryptionAvailable: () => boolean
  encryptString: (plainText: string) => Buffer
  decryptString: (encrypted: Buffer) => string
}

/**
 * Persists OIDC credentials in Electron's userData directory using OS keychain
 * encryption (`safeStorage`) when available, with an atomic `0600` file fallback
 * for headless environments without a system keyring.
 */
export class AuthCredentialStorage {
  private readonly filePath: string
  private readonly cipher: SafeStorageCipher

  constructor(filePath: string, cipher: SafeStorageCipher = safeStorage) {
    this.filePath = filePath
    this.cipher = cipher
  }

  load(): AuthStoredCredentials | null {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    }
    catch {
      return null
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    }
    catch {
      return null
    }

    const envelope = safeParse(StoredEnvelopeSchema, parsedJson)
    if (!envelope.success)
      return null

    let serialized: string
    try {
      if (envelope.output.encrypted) {
        if (!this.cipher.isEncryptionAvailable()) {
          log.warn('Encrypted auth credentials cannot be decrypted because safeStorage is unavailable')
          return null
        }
        serialized = this.cipher.decryptString(Buffer.from(envelope.output.payload, 'base64'))
      }
      else {
        serialized = envelope.output.payload
      }
    }
    catch (error) {
      log.withError(error).warn('Failed to decrypt persisted auth credentials', errorMessageFrom(error))
      return null
    }

    let credentialsJson: unknown
    try {
      credentialsJson = JSON.parse(serialized)
    }
    catch {
      return null
    }

    const parsed = safeParse(AuthStoredCredentialsSchema, credentialsJson)
    return parsed.success ? parsed.output : null
  }

  save(credentials: AuthStoredCredentials): void {
    const serialized = JSON.stringify(credentials)
    const encrypted = this.cipher.isEncryptionAvailable()
    const payload = encrypted
      ? this.cipher.encryptString(serialized).toString('base64')
      : serialized

    if (!encrypted)
      log.warn('safeStorage is unavailable; saving auth credentials with 0600 file permissions')

    const envelope = JSON.stringify({
      version: 1,
      encrypted,
      payload,
    })

    mkdirSync(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tempPath, envelope, { encoding: 'utf8', mode: 0o600 })
    renameSync(tempPath, this.filePath)
  }

  clear(): void {
    try {
      unlinkSync(this.filePath)
    }
    catch {
      // Ignore missing credential files during cleanup.
    }
  }
}

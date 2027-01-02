import type { Scope } from './contracts'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type KeyMode = 'windows-current-user' | 'development'

export interface Sealed {
  nonce: Uint8Array
  tag: Uint8Array
  ciphertext: Uint8Array
}

function windowsProtect(value: Buffer, method: 'Protect' | 'Unprotect', directory: string): Buffer {
  if (process.platform !== 'win32' || !process.env.SystemRoot)
    throw new Error('current-user-protection-unavailable')

  const command = [
    '$ErrorActionPreference = \'Stop\'',
    'Add-Type -AssemblyName System.Security',
    '$inputBytes = [Convert]::FromBase64String([Console]::ReadLine())',
    '$entropy = [Text.Encoding]::UTF8.GetBytes(\'AIRI/local-memory/keys/1\')',
    `$outputBytes = [Security.Cryptography.ProtectedData]::${method}($inputBytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Write([Convert]::ToBase64String($outputBytes))',
  ].join('\n')
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', command], {
    input: `${value.toString('base64')}\n`,
    env: { ...process.env, TEMP: directory, TMP: directory },
    windowsHide: true,
    timeout: 4000,
    maxBuffer: 8192,
  })
  try {
    if (result.status !== 0 || !result.stdout?.length)
      throw new Error('current-user-protection-unavailable')
    return Buffer.from(result.stdout.toString('ascii'), 'base64')
  }
  finally {
    result.stdout?.fill(0)
    result.stderr?.fill(0)
  }
}

/** The owner holds separate data and ledger keys. Only disposable development profiles use raw keys. */
export class Vault {
  #data: Buffer
  #suppression: Buffer

  constructor(directory: string, mode: KeyMode, initialized: boolean) {
    const keyFile = join(directory, mode === 'windows-current-user' ? 'key-v1.dpapi' : 'key-v1.fixture')
    let raw: Buffer
    if (existsSync(keyFile)) {
      const stored = readFileSync(keyFile)
      raw = mode === 'windows-current-user' ? windowsProtect(stored, 'Unprotect', directory) : stored
    }
    else {
      if (initialized)
        throw new Error('memory-key-missing')
      raw = randomBytes(32)
      try {
        const stored = mode === 'windows-current-user' ? windowsProtect(raw, 'Protect', directory) : raw
        const pending = `${keyFile}.${randomBytes(8).toString('hex')}.pending`
        writeFileSync(pending, stored, { flag: 'wx', flush: true, mode: 0o600 })
        renameSync(pending, keyFile)
      }
      catch (error) {
        raw.fill(0)
        throw error
      }
    }

    try {
      if (raw.length !== 32)
        throw new Error('invalid-memory-key')
      this.#data = Buffer.from(hkdfSync('sha256', raw, '', 'airi-memory/v1/data', 32))
      this.#suppression = Buffer.from(hkdfSync('sha256', raw, '', 'airi-memory/v1/suppression', 32))
    }
    finally {
      raw.fill(0)
    }
  }

  fingerprint(purpose: string, value: unknown): Buffer {
    return createHmac('sha256', this.#suppression).update(JSON.stringify([purpose, value])).digest()
  }

  seal(scope: Scope, item: string, revision: number, value: unknown): Sealed {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.#data, nonce)
    cipher.setAAD(aad(scope, item, revision))
    const plaintext = Buffer.from(JSON.stringify(value))
    try {
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      return { nonce, tag: cipher.getAuthTag(), ciphertext }
    }
    finally {
      plaintext.fill(0)
    }
  }

  open(scope: Scope, item: string, revision: number, sealed: Sealed): unknown {
    const cipher = createDecipheriv('aes-256-gcm', this.#data, sealed.nonce)
    cipher.setAAD(aad(scope, item, revision))
    cipher.setAuthTag(sealed.tag)
    const plaintext = cipher.update(sealed.ciphertext)
    try {
      cipher.final()
      return JSON.parse(plaintext.toString('utf8'))
    }
    finally {
      plaintext.fill(0)
    }
  }

  close(): void {
    this.#data.fill(0)
    this.#suppression.fill(0)
  }
}

function aad(scope: Scope, item: string, revision: number): Buffer {
  return Buffer.from(JSON.stringify(['airi-memory/vault', 1, scope.user, scope.character, item, revision]))
}

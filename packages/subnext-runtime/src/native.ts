import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import type { Evidence, MemorySource, RecallRequest, RecallResult, RuntimeStatus } from './contracts'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { mkdir, open, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { array, parse, string } from 'valibot'

import { evidenceSchema, statusSchema } from './contracts'

/**
 * Owns native processes and serializes all container operations of a service instance.
 * Profile and character ids become hex directory names. A client never supplies a filesystem path or native command.
 * Dispose aborts pending commands and kills the active child. Failed commands never report a successful write.
 */
export class SubnextRuntime {
  private queue = Promise.resolve()
  private disposed = false
  private readonly active = new Set<ChildProcessWithoutNullStreams>()

  constructor(private readonly options: { executable: string, dataDirectory: string }) {}

  private directory(profile: string) {
    return join(this.options.dataDirectory, Buffer.from(profile).toString('hex'))
  }

  private store(profile: string, scope: string | null) {
    return join(this.directory(profile), scope === null ? 'general.context' : `card-${Buffer.from(scope).toString('hex')}.context`)
  }

  private serialize<T>(run: () => Promise<T>) {
    const result = this.queue.then(() => {
      if (this.disposed)
        throw new Error('Memory service is closed.')
      return run()
    })
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private async command(profile: string, scope: string | null, operation: string, input: unknown): Promise<unknown> {
    const directory = this.directory(profile)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // Other service processes cannot open the same profile while a command is running.
    // A crash leaves this marker in place for explicit recovery instead of risking concurrent container writes.
    const lockPath = join(directory, '.lock')
    const lock = await open(lockPath, 'wx', 0o600)
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const child = spawn(this.options.executable, [operation, this.store(profile, scope)], { stdio: 'pipe', windowsHide: true })
        this.active.add(child)
        const chunks: Buffer[] = []
        let bytes = 0
        let overflow = false
        const timer = setTimeout(() => child.kill(), 60_000)
        child.stdout.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 1_048_576) {
            overflow = true
            child.kill()
          }
          else {
            chunks.push(chunk)
          }
        })
        // Native errors can contain paths or memory text. The browser receives only a fixed failure message.
        child.stderr.resume()
        child.stdin.on('error', () => {})
        child.on('error', () => reject(new Error('The Subnext executable could not start.')))
        child.on('close', (code) => {
          clearTimeout(timer)
          this.active.delete(child)
          if (code !== 0 || overflow) {
            reject(new Error('The Subnext command failed. Stored memory needs inspection before retrying a write.'))
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
          }
          catch {
            reject(new Error('Subnext returned an invalid result.'))
          }
        })
        child.stdin.end(JSON.stringify(input))
      })
    }
    finally {
      await lock.close()
      await unlink(lockPath)
    }
  }

  synchronize(profile: string, sources: MemorySource[]): Promise<RuntimeStatus[]> {
    return this.serialize(async () => {
      const groups = new Map<string | null, MemorySource[]>([[null, []]])
      for (const source of sources) {
        let group = groups.get(source.scope)
        if (!group) {
          group = []
          groups.set(source.scope, group)
        }
        group.push(source)
      }
      await mkdir(this.directory(profile), { recursive: true, mode: 0o700 })
      // Empty scopes still run so forgetting the final fact removes it from every derived container.
      for (const name of await readdir(this.directory(profile))) {
        if (/^card-(?:[0-9a-f]{2})+\.context$/u.test(name)) {
          const scope = Buffer.from(name.slice(5, -8), 'hex').toString('utf8')
          if (!groups.has(scope))
            groups.set(scope, [])
        }
      }
      const results: RuntimeStatus[] = []
      for (const [scope, group] of groups)
        results.push(parse(statusSchema, await this.command(profile, scope, 'synchronize', { sources: group })))
      return results
    })
  }

  recall(profile: string, request: RecallRequest): Promise<RecallResult> {
    return this.serialize(async () => {
      const scopes: Array<string | null> = request.persona ? [request.persona, null] : [null]
      const budgetTokens = Math.floor(request.budgetTokens / scopes.length)
      const budgetBytes = Math.floor((request.budgetBytes - 1024) / scopes.length)
      const hits: RecallResult['hits'] = []
      for (const scope of scopes) {
        const result = parse(array(evidenceSchema), await this.command(profile, scope, 'recall', {
          query: request.query,
          budgetTokens,
          budgetBytes,
        }))
        hits.push(...result.map((hit: Evidence) => ({ ...hit, scope: scope === null ? 'general' as const : 'own' as const })))
      }
      hits.sort((a, b) => b.score - a.score)
      return { version: 1, hits }
    })
  }

  explain(profile: string, persona: string | null, scope: 'own' | 'general', nodeId: string): Promise<string> {
    if (scope === 'own' && !persona)
      return Promise.reject(new Error('Own-scope explanations require a character persona.'))
    return this.serialize(async () => parse(string(), await this.command(profile, scope === 'own' ? persona : null, 'explain', { nodeId })))
  }

  dispose() {
    this.disposed = true
    for (const child of this.active)
      child.kill()
  }
}

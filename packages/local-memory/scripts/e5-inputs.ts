import process from 'node:process'

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import inputs from './e5-source.json' with { type: 'json' }

export { inputs }

type Input = typeof inputs[keyof typeof inputs]

async function download(input: Input, path: string, created: string[]) {
  const controller = new AbortController()
  const { signal } = controller
  const idle = setTimeout(() => controller.abort(new DOMException('download-stalled', 'TimeoutError')), 120_000)
  try {
    let url = new URL(input.url)
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (url.protocol !== 'https:' || url.port || url.username || url.password
        || !['huggingface.co', 'cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co'].includes(url.hostname)) {
        throw new Error('unapproved-redirect')
      }
      const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' })
      idle.refresh()
      if (response.status === 200 && response.body) {
        const length = response.headers.get('content-length')
        if (length !== null && Number(length) !== input.size) {
          await response.body.cancel()
          throw new Error('invalid-size')
        }
        let received = 0
        const file = await open(path, 'wx', 0o600)
        created.push(path)
        try {
          for await (const chunk of response.body) {
            if (chunk.byteLength)
              idle.refresh()
            received += chunk.byteLength
            if (received > input.size)
              throw new Error('invalid-size')
            await file.writeFile(chunk)
          }
        }
        finally {
          await file.close()
        }
        return
      }
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (![301, 302, 303, 307, 308].includes(response.status) || !location)
        throw new Error('unexpected-response')
      url = new URL(location, url)
    }
    throw new Error('redirect-limit')
  }
  catch (error) {
    signal.throwIfAborted()
    throw error
  }
  finally {
    clearTimeout(idle)
  }
}

/** Stage pinned files under a trusted private parent. Only --download can create files or contact the Hub. */
export async function stageInputs(mode: string, directory: string) {
  if (!directory || (mode !== '--verify' && mode !== '--download'))
    throw new Error('invalid-arguments')
  const root = resolve(directory)
  const created: string[] = []
  if (mode === '--download')
    await mkdir(root, { mode: 0o700 })
  try {
    if (!(await lstat(root)).isDirectory())
      throw new Error('invalid-directory')
    for (const input of Object.values(inputs)) {
      const path = join(root, input.name)
      if (mode === '--download') {
        for (let attempt = 0; ; attempt++) {
          try {
            await download(input, path, created)
            break
          }
          catch (error) {
            // Fetch reports connection loss and interrupted response streams as TypeError.
            const stalled = error instanceof DOMException && error.name === 'TimeoutError'
            if (attempt >= 2 || (!stalled && !(error instanceof TypeError)))
              throw error
            if (created.at(-1) === path) {
              await unlink(path)
              created.pop()
            }
            await delay(250 * 2 ** attempt)
          }
        }
      }
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size !== input.size)
        throw new Error('invalid-input')
      const digest = createHash('sha256')
      for await (const chunk of createReadStream(path))
        digest.update(chunk)
      if (digest.digest('hex') !== input.sha)
        throw new Error('digest-mismatch')
    }
  }
  catch (error) {
    if (mode === '--download') {
      await Promise.allSettled(created.map(path => unlink(path)))
      await rmdir(root).catch(() => {})
    }
    throw error
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 4)
      throw new Error('invalid-arguments')
    await stageInputs(process.argv[2], process.argv[3])
    process.stdout.write('Verified pinned E5 inputs. No runtime was installed.\n')
  }
  catch {
    process.stderr.write('E5 staging failed. Discard partial downloads. Check permissions, network access and file hashes.\n')
    process.exitCode = 1
  }
}

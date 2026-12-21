import process, { env, platform } from 'node:process'

import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { SubnextServer } from '../server'

/**
 * Starts the local full-runtime host. Configuration stays outside browser bundles.
 *
 * Call stack:
 * run -> SubnextServer -> SubnextRuntime -> pinned native Dcr -> .context containers
 */
async function run() {
  const token = env.AIRI_SUBNEXT_TOKEN ?? ''
  const origins = (env.AIRI_SUBNEXT_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean)
  const port = Number(env.AIRI_SUBNEXT_PORT ?? 4467)
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error('AIRI_SUBNEXT_PORT must be a valid port.')
  const server = new SubnextServer({
    token,
    origins,
    port,
    executable: env.AIRI_SUBNEXT_BINARY ?? resolve(import.meta.dirname, platform === 'win32' ? 'airi-subnext.exe' : 'airi-subnext'),
    dataDirectory: env.AIRI_SUBNEXT_DATA ?? resolve(homedir(), '.airi/subnext'),
  })
  const listeningPort = await server.ready()
  console.info(`Subnext memory service is ready on loopback port ${listeningPort}.`)
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => void server.close())
}

void run().catch(() => {
  console.error('Subnext could not start. Check its token, origin allowlist, native binary, and data directory.')
  process.exitCode = 1
})

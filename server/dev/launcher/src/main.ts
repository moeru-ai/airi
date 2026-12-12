import process from 'node:process'

import { fileURLToPath } from 'node:url'

import { serve } from '@hono/node-server'
import { injeca } from 'injeca'

import { createApp } from './app'
import { Launcher } from './launcher'
import { HostRuntime } from './runtime'

/**
 * Starts the independent local startup page. Only the page action starts the stack.
 *
 * Call stack:
 * main -> injeca.start -> HostRuntime -> Launcher -> createApp -> serve
 */
async function main() {
  const root = fileURLToPath(new URL('../../../../', import.meta.url))
  const host = injeca.provide('local-launcher:host', () => new HostRuntime(root))
  await injeca.start()
  const { host: runtime } = await injeca.resolve({ host })
  if (!runtime)
    throw new Error('Host runtime is unavailable')
  const launcher = new Launcher(runtime)
  const app = createApp(launcher, root)
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 6110 })
  let checking = false
  const monitor = setInterval(async () => {
    if (checking)
      return
    checking = true
    try {
      await launcher.refresh()
    }
    finally {
      checking = false
    }
  }, 10_000)
  const close = () => {
    clearInterval(monitor)
    launcher.dispose()
    runtime.dispose()
    server.close()
  }
  server.on('error', () => {
    close()
    process.exitCode = 1
  })
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  process.stdout.write('AIRI launcher: http://127.0.0.1:6110\n')
}

void main().catch(() => {
  process.stderr.write('Local launcher failed to start.\n')
  process.exitCode = 1
})

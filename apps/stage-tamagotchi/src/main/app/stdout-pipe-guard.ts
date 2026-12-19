import type { Writable } from 'node:stream'

/**
 * Installs a POSIX `EPIPE` error listener on a standard output stream.
 *
 * When a parent launcher or terminal closes stdout/stderr while Electron main is still running, writing via
 * `console.log`/`console.error` emits `EPIPE` on the stream. Without a listener, Node raises an uncaught exception,
 * which error reporters then log back to `console.error`, creating an infinite EPIPE loop.
 */
export function installBrokenPipeGuard(streams: ReadonlyArray<Pick<Writable, 'on'> | undefined>): void {
  for (const stream of streams) {
    stream?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE')
        return
      throw error
    })
  }
}

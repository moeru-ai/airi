import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { net, protocol } from 'electron'

const modelAssetName = /^\/(?:preload-[\w-]+\.data|preload\.js-[\w-]+\.metadata)$/

/** The URL names a fixed asset. Never turn a caller's path into a filesystem path. */
async function resolveAsset(pathname: string, directory: string) {
  if (modelAssetName.test(pathname))
    return pathname.slice(1)
  if (import.meta.env.VITE_DISTRIBUTION !== 'steam')
    return
  if (pathname === '/onnx-community/silero-vad/onnx/model.onnx')
    return 'silero-vad.onnx'
  if (pathname === '/ort-wasm-simd-threaded.jsep.wasm')
    return (await readdir(directory)).find(name => /^ort-wasm-simd-threaded\.jsep-[\w-]+\.wasm$/.test(name))
}

/**
 * Serves only bundled speech assets from the renderer build directory.
 *
 * Triggering workflow:
 *
 * `Sherpaw` asset URL in the renderer
 *   -> `airi-sherpaw://assets/<filename>` request
 *     -> `protocol.handle`
 *       -> `net.fetch` from the renderer assets directory
 *
 * The handler calls `getRendererDirectory` for each request, not at setup.
 * Thus it reads from the same renderer root that windows load from.
 */
export function setupSherpawModelAssetsProtocol(getRendererDirectory: () => string): void {
  // NOTICE:
  // Renderer fetch cannot read local model files through file:// in Electron.
  // Sherpaw loads its model pair with fetch before it starts a Worker session.
  // Source: Electron protocol.handle documentation and the Electron preview smoke test.
  // Removal condition: the renderer uses a fetchable application protocol for local assets.
  protocol.handle('airi-sherpaw', async (request) => {
    const url = new URL(request.url)
    const directory = join(getRendererDirectory(), 'assets')
    const filename = url.host === 'assets' ? await resolveAsset(url.pathname, directory) : undefined
    if (!filename)
      return new Response('Not Found', { status: 404 })

    const fileURL = pathToFileURL(join(directory, filename))
    const response = await net.fetch(fileURL.href, { signal: request.signal })
    const headers = new Headers(response.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    if (filename.endsWith('.wasm'))
      headers.set('Content-Type', 'application/wasm')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  })
}

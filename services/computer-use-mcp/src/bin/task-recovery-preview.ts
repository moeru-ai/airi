import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

import { createRecoveryDemo } from './drawing-recovery-demo'
import { previewCss, previewPage, previewScript } from './task-recovery-preview-ui'

const assets = new Map<string, [string, string]>([
  ['/preview.css', ['text/css', previewCss]],
  ['/preview.js', ['text/javascript', previewScript]],
])

/**
 * Bind one isolated editor to a temporary loopback port. The page receives
 * its session token in a same-origin response header, never in a URL.
 * The caller owns the listener and must close it even after an early exit.
 */
export async function startRecoveryPreview() {
  const token = randomBytes(32).toString('hex')
  const demo = await createRecoveryDemo()
  let host = ''
  let pending: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    const { url, method, headers } = req
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Security-Policy', 'default-src \'none\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; frame-ancestors \'none\'; form-action \'none\'; base-uri \'none\'')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    if (!url || !host || headers.host !== host || (headers.origin !== undefined && headers.origin !== `http://${host}`))
      return res.writeHead(403).end()
    if (headers['transfer-encoding'] !== undefined || (headers['content-length'] !== undefined && headers['content-length'] !== '0'))
      return res.writeHead(413).end()

    if (method === 'GET' && url === '/') {
      const { locale, document } = previewPage(headers['accept-language'])
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Language': locale,
        'Vary': 'Accept-Language',
      }).end(document)
    }

    const asset = assets.get(url)
    if (method === 'GET' && asset)
      return res.writeHead(200, { 'Content-Type': `${asset[0]}; charset=utf-8` }).end(asset[1])

    if (headers['sec-fetch-site'] !== 'same-origin')
      return res.writeHead(403).end()

    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (method === 'GET' && url === '/state' && headers['x-airi-preview'] === 'init') {
      res.setHeader('X-Airi-Preview', token)
      return res.end(JSON.stringify(demo.snapshot()))
    }
    if (method !== 'POST' || (url !== '/reconnect' && url !== '/edit' && url !== '/close'))
      return res.writeHead(404).end()
    if (headers.origin !== `http://${host}` || headers['x-airi-preview'] !== token)
      return res.writeHead(403).end()

    // Two pages must not both start the same recovery read.
    if (pending || closing)
      return res.writeHead(409).end()
    pending = demo.advance(url).then((frame) => {
      if (!frame)
        res.writeHead(409).end()
      else
        res.end(JSON.stringify(frame))
    }).catch(() => {
      res.writeHead(500).end()
    }).finally(() => {
      pending = undefined
    })
  })

  async function stop() {
    if (server.listening) {
      const stopped = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await stopped
    }
    await pending
    await demo.close()
  }

  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1')
      throw new Error('No loopback address for the preview.')

    host = `127.0.0.1:${address.port}`
    return {
      url: `http://${host}/`,
      close: () => closing ??= stop(),
    }
  }
  catch (error) {
    await stop()
    throw error
  }
}

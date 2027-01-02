import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'

import { errorMessageFrom } from '@moeru/std'

export type DraftMode = 'fake-toast' | 'real-save'

export interface DraftRecord {
  id: string
  mode: DraftMode
  version: number
  content: string
  writeCount: number
  lastExecutionId?: string
  writeMarker?: string
}

export interface DraftReadback {
  target: string
  observedVersion: number
  lastExecutionId?: string
  writeMarker?: string
  writeCount: number
}

export interface BrowserDraftFixtureApp {
  baseUrl: string
  setDropNextResponse: (drop: boolean, targetId?: string) => void
  getReadback: (id: string) => DraftReadback
  getWriteCount: (id?: string) => number
  close: () => Promise<void>
}

export interface BrowserDomDraftSnapshot {
  id: string
  displayedVersion: number
  inputValue: string
  saveState: string
  saveButtonVisible: boolean
}

export interface BrowserDomObservation {
  url: string
  toastText: string
  networkStatus: string
  drafts: Record<string, BrowserDomDraftSnapshot>
}

export interface BrowserSaveClickResult {
  domAfter: BrowserDomObservation
  requestFailed: boolean
  failureMessage?: string
}

export interface BrowserDraftDriver {
  observeDom: () => Promise<BrowserDomObservation>
  clickSave: (draftId: string) => Promise<BrowserSaveClickResult>
  readback: (draftId: string) => Promise<DraftReadback>
  close: () => Promise<void>
}

interface PlaywrightLikePage {
  goto: (url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }) => Promise<unknown>
  url: () => string
  click: (selector: string) => Promise<void>
  waitForFunction: (fn: string | ((arg: string) => boolean), arg?: string, options?: { timeout?: number }) => Promise<unknown>
  evaluate: <T>(fn: string) => Promise<T>
  close: () => Promise<void>
}

interface PlaywrightLikeContext {
  newPage: () => Promise<PlaywrightLikePage>
  close: () => Promise<void>
}

interface PlaywrightLikeBrowser {
  newContext: () => Promise<PlaywrightLikeContext>
  close: () => Promise<void>
}

interface PlaywrightLikeModule {
  chromium: {
    launch: (options?: { headless?: boolean }) => Promise<PlaywrightLikeBrowser>
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function renderFixtureHtml(drafts: DraftRecord[]): string {
  const sections = drafts.map((draft) => {
    const id = escapeHtml(draft.id)
    const content = escapeHtml(draft.content)
    return `
      <section class="draft-card" id="draft-${id}" data-draft-id="${id}" data-mode="${draft.mode}" data-save-state="idle">
        <h2>Draft: ${id}</h2>
        <p>Displayed Version: <span id="version-${id}" data-version="${draft.version}">${draft.version}</span></p>
        <label for="input-${id}">Content</label>
        <input id="input-${id}" type="text" value="${content}" />
        <button id="save-${id}" type="button" data-save-button="${id}">Save ${id}</button>
        <span class="draft-status" id="status-${id}">idle</span>
      </section>
    `
  }).join('\n')

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>AIRI Multi-Step Draft Verification Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; }
    .draft-card { border: 1px solid #ccc; border-radius: 8px; padding: 12px 16px; margin-bottom: 12px; }
    #toast { margin-top: 12px; padding: 8px 12px; background: #eef6ee; border: 1px solid #7ab37a; min-height: 20px; }
    #network-status { margin-top: 8px; font-family: monospace; color: #333; }
  </style>
</head>
<body>
  <h1>Multi-Step Draft Fixture</h1>
  ${sections}
  <div id="toast" role="status" aria-live="polite"></div>
  <div id="network-status">ready</div>
  <script>
    (function () {
      const toastEl = document.getElementById('toast')
      const networkEl = document.getElementById('network-status')

      for (const button of document.querySelectorAll('[data-save-button]')) {
        button.addEventListener('click', async () => {
          const id = button.getAttribute('data-save-button')
          const card = document.getElementById('draft-' + id)
          const versionEl = document.getElementById('version-' + id)
          const inputEl = document.getElementById('input-' + id)
          const statusEl = document.getElementById('status-' + id)
          const displayedVersion = Number(versionEl.textContent || '0')

          card.setAttribute('data-save-state', 'pending')
          statusEl.textContent = 'saving'
          networkEl.textContent = 'saving:' + id
          button.disabled = true

          try {
            const response = await fetch('/api/save/' + encodeURIComponent(id), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                content: inputEl.value,
                claimedVersion: displayedVersion + 1,
              }),
            })
            if (!response.ok) {
              throw new Error('HTTP ' + response.status)
            }
            const payload = await response.json()
            if (typeof payload.toast === 'string') {
              toastEl.textContent = payload.toast
            }
            if (typeof payload.displayedVersion === 'number') {
              versionEl.textContent = String(payload.displayedVersion)
              versionEl.setAttribute('data-version', String(payload.displayedVersion))
            }
            statusEl.textContent = 'saved'
            networkEl.textContent = 'ok:' + id
            card.setAttribute('data-save-state', 'done')
          }
          catch (err) {
            const message = errorMessageFrom(err) ?? String(err)
            statusEl.textContent = 'error'
            networkEl.textContent = 'disconnected:' + id + ':' + message
            card.setAttribute('data-save-state', 'error')
          }
          finally {
            button.disabled = false
          }
        })
      }
    })()
  </script>
</body>
</html>`
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text)
    return {}
  return JSON.parse(text) as Record<string, unknown>
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

export async function startBrowserDraftFixtureApp(): Promise<BrowserDraftFixtureApp> {
  const drafts = new Map<string, DraftRecord>([
    [
      'order_1',
      {
        id: 'order_1',
        mode: 'fake-toast',
        version: 100,
        content: 'Initial order_1 draft',
        writeCount: 0,
      },
    ],
    [
      'order_2',
      {
        id: 'order_2',
        mode: 'real-save',
        version: 200,
        content: 'Initial order_2 draft',
        writeCount: 0,
      },
    ],
  ])

  let dropNextResponse = false
  let dropTargetId: string | undefined
  let executionCounter = 0
  const sockets = new Set<Socket>()

  const getReadback = (id: string): DraftReadback => {
    const draft = drafts.get(id)
    if (!draft)
      throw new Error(`Unknown draft id: ${id}`)
    return {
      target: draft.id,
      observedVersion: draft.version,
      lastExecutionId: draft.lastExecutionId,
      writeMarker: draft.writeMarker,
      writeCount: draft.writeCount,
    }
  }

  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET'
      const rawUrl = req.url ?? '/'
      const url = new URL(rawUrl, 'http://127.0.0.1')

      if (method === 'GET' && url.pathname === '/') {
        const html = renderFixtureHtml(Array.from(drafts.values()))
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
        })
        res.end(html)
        return
      }

      if (method === 'GET' && url.pathname.startsWith('/api/readback/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/readback/'.length))
        if (!drafts.has(id)) {
          sendJson(res, 404, { error: `Unknown draft: ${id}` })
          return
        }
        sendJson(res, 200, getReadback(id) as unknown as Record<string, unknown>)
        return
      }

      if (method === 'POST' && url.pathname.startsWith('/api/save/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/save/'.length))
        const draft = drafts.get(id)
        if (!draft) {
          sendJson(res, 404, { error: `Unknown draft: ${id}` })
          return
        }

        const body: Record<string, unknown> = await readJsonBody(req).catch(() => ({}))
        const nextContent = typeof body.content === 'string' ? body.content : draft.content

        if (draft.mode === 'fake-toast') {
          // Fake-toast trap: intentionally do NOT update DB version or writeCount.
          const claimedVersion = typeof body.claimedVersion === 'number'
            ? body.claimedVersion
            : draft.version + 1
          sendJson(
            res,
            200,
            {
              ok: true,
              target: draft.id,
              toast: 'Saved',
              displayedVersion: claimedVersion,
              persisted: false,
            },
            { Connection: 'close' },
          )
          return
        }

        // Atomic commit in real-save mode
        executionCounter += 1
        draft.version += 1
        draft.content = nextContent
        draft.writeCount += 1
        draft.lastExecutionId = `exec-${draft.id}-${executionCounter}`
        draft.writeMarker = `write-marker-${draft.id}-v${draft.version}`

        if (dropNextResponse && (!dropTargetId || dropTargetId === draft.id)) {
          dropNextResponse = false
          dropTargetId = undefined
          // Simulate disconnect-after-commit: DB is already mutated.
          // Write a truncated HTTP response before resetting the socket so Chromium
          // cannot silently treat it as a stale keep-alive connection and replay the POST.
          req.socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 512\r\nConnection: close\r\n\r\n{"partial":',
            () => {
              req.socket.destroy()
            },
          )
          return
        }

        sendJson(
          res,
          200,
          {
            ok: true,
            target: draft.id,
            toast: 'Saved',
            displayedVersion: draft.version,
            executionId: draft.lastExecutionId,
            writeMarker: draft.writeMarker,
            writeCount: draft.writeCount,
            persisted: true,
          },
          { Connection: 'close' },
        )
        return
      }

      sendJson(res, 404, { error: `Not found: ${method} ${url.pathname}` })
    })().catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: errorMessageFrom(err) ?? String(err) })
      }
      else {
        res.destroy()
      }
    })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (!address || typeof address !== 'object')
    throw new Error('Failed to bind browser draft fixture app')

  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    setDropNextResponse(drop: boolean, targetId?: string) {
      dropNextResponse = drop
      dropTargetId = drop ? targetId : undefined
    },
    getReadback,
    getWriteCount(id?: string) {
      if (id !== undefined)
        return drafts.get(id)?.writeCount ?? 0
      let total = 0
      for (const draft of drafts.values())
        total += draft.writeCount
      return total
    },
    async close() {
      for (const socket of sockets)
        socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

function loadPlaywright(): PlaywrightLikeModule {
  const require = createRequire(import.meta.url)
  return require('playwright') as PlaywrightLikeModule
}

export async function createBrowserDraftDriver(baseUrl: string): Promise<BrowserDraftDriver> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '')
  const playwright = loadPlaywright()
  const browser = await playwright.chromium.launch({ headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  let closed = false

  await page.goto(normalizedBaseUrl, { waitUntil: 'domcontentloaded' })

  const observeDom = async (): Promise<BrowserDomObservation> => {
    return await page.evaluate<BrowserDomObservation>(`(() => {
      const toastEl = document.getElementById('toast')
      const networkEl = document.getElementById('network-status')
      const drafts = {}

      for (const section of document.querySelectorAll('[data-draft-id]')) {
        const id = section.getAttribute('data-draft-id') || ''
        if (!id)
          continue
        const versionEl = document.getElementById('version-' + id)
        const inputEl = document.getElementById('input-' + id)
        const buttonEl = document.getElementById('save-' + id)
        drafts[id] = {
          id,
          displayedVersion: Number((versionEl && versionEl.textContent) || '0'),
          inputValue: inputEl && typeof inputEl.value === 'string' ? inputEl.value : '',
          saveState: section.getAttribute('data-save-state') || 'idle',
          saveButtonVisible: Boolean(buttonEl && !buttonEl.hidden),
        }
      }

      return {
        url: window.location.href,
        toastText: ((toastEl && toastEl.textContent) || '').trim(),
        networkStatus: ((networkEl && networkEl.textContent) || '').trim(),
        drafts,
      }
    })()`)
  }

  const clickSave = async (draftId: string): Promise<BrowserSaveClickResult> => {
    await page.click(`#save-${draftId}`)
    const idLiteral = JSON.stringify(draftId)
    await page.waitForFunction(
      `(() => {
        const card = document.getElementById('draft-' + ${idLiteral})
        const state = card && card.getAttribute('data-save-state')
        return state === 'done' || state === 'error'
      })()`,
      undefined,
      { timeout: 10_000 },
    )
    const domAfter = await observeDom()
    const saveState = domAfter.drafts[draftId]?.saveState
    const requestFailed = saveState === 'error'
    return {
      domAfter,
      requestFailed,
      failureMessage: requestFailed ? domAfter.networkStatus : undefined,
    }
  }

  const readback = async (draftId: string): Promise<DraftReadback> => {
    const response = await fetch(`${normalizedBaseUrl}/api/readback/${encodeURIComponent(draftId)}`)
    if (!response.ok) {
      throw new Error(`Independent readback failed for ${draftId}: HTTP ${response.status}`)
    }
    return await response.json() as DraftReadback
  }

  const close = async (): Promise<void> => {
    if (closed)
      return
    closed = true
    await page.close().catch(() => {})
    await context.close().catch(() => {})
    await browser.close().catch(() => {})
  }

  return {
    observeDom,
    clickSave,
    readback,
    close,
  }
}

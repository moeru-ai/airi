import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { createTestConfig } from '../test-fixtures'
import { createWindowsNativeExecutor, WindowsNativeExecutorError } from './windows-native'

function createMockDaemon(handler: (req: { id: number, method: string, params: Record<string, unknown> }) => Record<string, unknown>) {
  const proc = new EventEmitter() as ChildProcessWithoutNullStreams & { killed: boolean, exitCode: number | null }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  proc.stdin = stdin
  proc.stdout = stdout
  proc.stderr = stderr
  proc.killed = false
  proc.exitCode = null
  proc.kill = () => {
    proc.killed = true
    proc.exitCode = 0
    queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'))
    return true
  }

  let buf = ''
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim())
        continue
      const req = JSON.parse(line) as { id: number, method: string, params: Record<string, unknown> }
      const resp = handler(req)
      stdout.write(`${JSON.stringify({ id: req.id, ...resp })}\n`)
    }
  })

  return proc
}

describe('createWindowsNativeExecutor', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length)
      rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('observes windows, captures native UIA tree, and enforces atomic TOCTOU rejection before click', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-win-native-'))
    dirs.push(dir)
    const fakePng = join(dir, 'cap.png')
    writeFileSync(fakePng, Buffer.from([137, 80, 78, 71]))

    const seenClicks: Record<string, unknown>[] = []
    const mock = createMockDaemon((req) => {
      switch (req.method) {
        case 'get_foreground':
          return { ok: true, result: { hwnd: 1001, pid: 222, appName: 'notepad.exe', windowTitle: 'Doc.txt', bounds: { x: 0, y: 0, width: 800, height: 600 } } }
        case 'observe_windows':
          return {
            ok: true,
            result: {
              frontmostAppName: 'notepad.exe',
              frontmostWindowTitle: 'Doc.txt',
              windows: [{ id: 'hwnd:1001', pid: 222, appName: 'notepad.exe', title: 'Doc.txt', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }],
              elapsedMs: 1.8,
            },
          }
        case 'capture_uia':
          return {
            ok: true,
            result: {
              pid: 222,
              appName: 'notepad.exe',
              root: { role: 'AXWindow', title: 'Doc.txt', children: [{ role: 'AXButton', title: 'Save', enabled: true, bounds: { x: 10, y: 10, width: 60, height: 24 }, children: [] }] },
              truncated: false,
              maxDepth: 6,
            },
          }
        case 'screenshot':
          return { ok: true, result: { unchanged: false, digest: 'abc123', path: fakePng, width: 1920, height: 1080, elapsedMs: 12.4 } }
        case 'click': {
          seenClicks.push(req.params)
          const exp = req.params.expectedForeground as { appName?: string } | undefined
          if (exp?.appName && exp.appName !== 'notepad.exe') {
            return {
              ok: false,
              errorCode: 'foreground_changed_toctou',
              error: 'Foreground changed before input injection',
              result: { performed: false, observedForeground: { appName: 'other.exe' } },
            }
          }
          return { ok: true, result: { performed: true, elapsedMs: 0.9 } }
        }
        default:
          return { ok: false, errorCode: 'unknown', error: 'unknown' }
      }
    })

    const executor = createWindowsNativeExecutor(
      createTestConfig({ executor: 'windows-native', sessionRoot: dir, screenshotsDir: dir }),
      { binaryPath: 'mock-native.exe', spawnFn: () => mock },
    )

    const fg = await executor.getForegroundContext()
    expect(fg.available).toBe(true)
    expect(fg.appName).toBe('notepad.exe')

    const obs = await executor.observeWindows({ limit: 10 })
    expect(obs.windows).toHaveLength(1)
    expect(obs.provenance?.backend).toBe('windows-native')

    const ax = await executor.captureAXTree?.({ maxDepth: 6, maxNodes: 60 })
    expect(ax?.root.children[0]?.role).toBe('AXButton')
    expect(ax?.root.children[0]?.title).toBe('Save')

    const shot = await executor.takeScreenshot({ label: 'test' })
    expect(shot.width).toBe(1920)
    expect(shot.dataBase64.length).toBeGreaterThan(0)

    await expect(executor.click(
      { x: 20, y: 20, button: 'left', pointerTrace: [] },
      { approvedForeground: { available: true, platform: 'win32', appName: 'chrome.exe' } },
    )).rejects.toThrow(WindowsNativeExecutorError)
    expect(seenClicks[0]?.expectedForeground).toMatchObject({ appName: 'chrome.exe' })

    const okClick = await executor.click(
      { x: 20, y: 20, button: 'left', pointerTrace: [] },
      { approvedForeground: { available: true, platform: 'win32', appName: 'notepad.exe' } },
    )
    expect(okClick.performed).toBe(true)
    expect(okClick.backend).toBe('windows-native')

    await executor.close?.()
    expect(mock.killed).toBe(true)
  })

  it('forwards deltaOnly/roiBounds for DXGI unchanged capture and enforces expectedForeground on pinned scroll', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-win-native-dxgi-'))
    dirs.push(dir)
    const fakePng = join(dir, 'cap-dxgi.png')
    writeFileSync(fakePng, Buffer.from([137, 80, 78, 71]))

    const seenScreenshots: Record<string, unknown>[] = []
    const seenScrolls: Record<string, unknown>[] = []
    const mock = createMockDaemon((req) => {
      switch (req.method) {
        case 'screenshot': {
          seenScreenshots.push(req.params)
          if (req.params.deltaOnly) {
            return {
              ok: true,
              result: {
                backend: 'dxgi',
                unchanged: true,
                digest: 'dxgi-hash-1',
                width: 1920,
                height: 1080,
                dirtyRects: [],
                dirtyAreaRatio: 0,
                elapsedMs: 0.4,
              },
            }
          }
          return {
            ok: true,
            result: {
              backend: 'dxgi',
              unchanged: false,
              digest: 'dxgi-hash-1',
              path: fakePng,
              width: 1920,
              height: 1080,
              dirtyRects: [{ x: 10, y: 20, width: 100, height: 50 }],
              dirtyAreaRatio: 0.05,
              elapsedMs: 5.2,
            },
          }
        }
        case 'scroll': {
          seenScrolls.push(req.params)
          return {
            ok: true,
            result: { performed: true, cursorPinned: true, elapsedMs: 0.6 },
          }
        }
        default:
          return { ok: false, errorCode: 'unknown', error: 'unknown' }
      }
    })

    const executor = createWindowsNativeExecutor(
      createTestConfig({ executor: 'windows-native', sessionRoot: dir, screenshotsDir: dir }),
      { binaryPath: 'mock-native.exe', spawnFn: () => mock },
    )

    const roi = { x: 100, y: 100, width: 640, height: 480 }
    const first = await executor.takeScreenshot({ label: 'initial', roiBounds: roi })
    expect(first.backend).toBe('dxgi')
    expect(first.unchanged).toBe(false)
    expect(first.dirtyRects).toEqual([{ x: 10, y: 20, width: 100, height: 50 }])
    expect(first.dirtyAreaRatio).toBe(0.05)
    expect(first.dataBase64.length).toBeGreaterThan(0)
    expect(seenScreenshots[0]).toMatchObject({ deltaOnly: false, roiBounds: roi })

    const second = await executor.takeScreenshot({ label: 'delta', deltaOnly: true, roiBounds: roi })
    expect(second.backend).toBe('dxgi')
    expect(second.unchanged).toBe(true)
    expect(second.dataBase64).toBe('')
    expect(second.path).toBe(fakePng)
    expect(second.dirtyRects).toEqual([])
    expect(second.dirtyAreaRatio).toBe(0)
    expect(seenScreenshots[1]).toMatchObject({ deltaOnly: true, lastDigest: 'dxgi-hash-1', roiBounds: roi })

    const scrollRes = await executor.scroll(
      { deltaX: 0, deltaY: -120 },
      { approvedForeground: { available: true, platform: 'win32', appName: 'notepad.exe', windowTitle: 'Doc.txt' } },
    )
    expect(scrollRes.performed).toBe(true)
    expect(scrollRes.notes[0]).toContain('cursorPinned=true')
    expect(seenScrolls[0]?.expectedForeground).toMatchObject({ appName: 'notepad.exe', windowTitle: 'Doc.txt' })

    await executor.close?.()
  })
})

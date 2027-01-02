import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Interface } from 'node:readline'

import type { AXNode, AXSnapshot } from '../accessibility/types'
import type {
  Bounds,
  ClickActionInput,
  ComputerUseConfig,
  DesktopExecutor,
  DisplayInfo,
  ExecutionTarget,
  ExecutorActionResult,
  ExecutorCallOptions,
  FocusAppActionInput,
  ForegroundContext,
  OpenAppActionInput,
  PermissionInfo,
  PointerTracePoint,
  PressKeysActionInput,
  ScreenshotArtifact,
  ScreenshotRequest,
  ScrollActionInput,
  TypeTextActionInput,
  WaitActionInput,
  WindowObservation,
} from '../types'

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

export interface WindowsNativeExecutorOptions {
  binaryPath?: string
  spawnFn?: (cmd: string, args: string[]) => ChildProcessWithoutNullStreams
  requestTimeoutMs?: number
}

interface NativeResponse {
  id: number | string | null
  ok: boolean
  result?: Record<string, unknown>
  errorCode?: string
  error?: string
}

interface NativeUiaNode {
  role: string
  title?: string
  automationId?: string
  bounds?: Bounds
  enabled?: boolean
  children?: NativeUiaNode[]
}

export class WindowsNativeExecutorError extends Error {
  readonly code: string
  readonly observedForeground?: Record<string, unknown>

  constructor(code: string, message: string, observedForeground?: Record<string, unknown>) {
    super(message)
    this.name = 'WindowsNativeExecutorError'
    this.code = code
    this.observedForeground = observedForeground
  }
}

function buildExpectedForeground(options?: ExecutorCallOptions) {
  const ref = options?.approvedForeground ?? options?.targetWindowContext
  if (!ref || !ref.available)
    return undefined
  const out: Record<string, unknown> = {}
  if (ref.ownerPid)
    out.pid = ref.ownerPid
  if (ref.appName)
    out.appName = ref.appName
  if (ref.windowTitle)
    out.windowTitle = ref.windowTitle
  return Object.keys(out).length > 0 ? out : undefined
}

function mapUiaTree(raw: NativeUiaNode, snapshotId: string, uidToNode: Map<string, AXNode>, counter: { n: number }): AXNode {
  const uid = `${snapshotId}_${counter.n++}`
  const node: AXNode = {
    uid,
    role: raw.role || 'AXGroup',
    title: raw.title,
    description: raw.automationId,
    enabled: raw.enabled,
    bounds: raw.bounds,
    children: [],
  }
  uidToNode.set(uid, node)
  for (const child of raw.children ?? []) {
    node.children.push(mapUiaTree(child, snapshotId, uidToNode, counter))
  }
  return node
}

export function createWindowsNativeExecutor(
  config: ComputerUseConfig,
  options: WindowsNativeExecutorOptions = {},
): DesktopExecutor {
  const binaryPath = options.binaryPath ?? config.windowsNative?.binaryPath
  const spawnFn = options.spawnFn ?? ((cmd: string, args: string[]) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }))
  const requestTimeoutMs = options.requestTimeoutMs ?? config.timeoutMs

  let child: ChildProcessWithoutNullStreams | undefined
  let rl: Interface | undefined
  let nextId = 1
  let nextSnapshotId = 1
  let lastScreenshotDigest: string | undefined
  let lastScreenshotPath: string | undefined
  const pending = new Map<number, {
    resolve: (res: NativeResponse) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  const rejectAllPending = (reason: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(reason)
      pending.delete(id)
    }
  }

  const ensureDaemon = async () => {
    if (child && !child.killed && child.exitCode === null)
      return child
    if (!binaryPath)
      throw new WindowsNativeExecutorError('binary_not_found', 'windows-native binary not configured (set COMPUTER_USE_NATIVE_BIN)')

    const proc = spawnFn(binaryPath, [])
    child = proc
    rl = createInterface({ input: proc.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed)
        return
      let parsed: NativeResponse
      try {
        parsed = JSON.parse(trimmed) as NativeResponse
      }
      catch {
        return
      }
      if (typeof parsed.id === 'number') {
        const entry = pending.get(parsed.id)
        if (entry) {
          clearTimeout(entry.timer)
          pending.delete(parsed.id)
          entry.resolve(parsed)
        }
      }
    })
    proc.once('exit', (code, signal) => {
      if (child === proc) {
        child = undefined
        rl?.close()
        rl = undefined
      }
      rejectAllPending(new WindowsNativeExecutorError('daemon_exited', `computer-use-native exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`))
    })
    proc.once('error', (err) => {
      rejectAllPending(err instanceof Error ? err : new Error(String(err)))
    })
    return proc
  }

  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const proc = await ensureDaemon()
    const id = nextId++
    const response = await new Promise<NativeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new WindowsNativeExecutorError('rpc_timeout', `windows-native ${method} timed out after ${requestTimeoutMs}ms`))
      }, requestTimeoutMs)
      pending.set(id, { resolve, reject, timer })
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
        if (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err)
        }
      })
    })

    if (!response.ok) {
      const observed = response.result?.observedForeground as Record<string, unknown> | undefined
      throw new WindowsNativeExecutorError(
        response.errorCode ?? 'native_error',
        response.error ?? `windows-native ${method} failed`,
        observed,
      )
    }
    return response.result ?? {}
  }

  const executionTarget = (): ExecutionTarget => ({
    mode: 'local-windowed',
    transport: 'local',
    hostName: hostname(),
    sessionTag: config.sessionTag,
    isolated: false,
    tainted: false,
    note: 'Rust Windows native UIA/capture/SendInput daemon with atomic TOCTOU foreground check',
  })

  const actionResult = (notes: string[]): ExecutorActionResult => ({
    performed: true,
    backend: 'windows-native',
    notes,
    executionTarget: executionTarget(),
  })

  return {
    kind: 'windows-native',
    describe: () => ({
      kind: 'windows-native',
      notes: ['Persistent Rust Win32 daemon: native UIA tree, DXGI Desktop Duplication dirty-rect capture (with GDI BitBlt fallback), bounds-pinned scroll, atomic foreground check before SendInput'],
    }),
    getExecutionTarget: async () => executionTarget(),
    getForegroundContext: async (): Promise<ForegroundContext> => {
      const res = await rpc('get_foreground')
      const hwnd = typeof res.hwnd === 'number' ? res.hwnd : 0
      return {
        available: hwnd > 0,
        appName: typeof res.appName === 'string' ? res.appName : undefined,
        windowTitle: typeof res.windowTitle === 'string' ? res.windowTitle : undefined,
        windowId: hwnd > 0 ? `hwnd:${hwnd}` : undefined,
        ownerPid: typeof res.pid === 'number' ? res.pid : undefined,
        windowBounds: res.bounds as Bounds | undefined,
        platform: 'win32',
      }
    },
    getDisplayInfo: async (): Promise<DisplayInfo> => {
      const res = await rpc('get_display_info')
      const scaleFactor = typeof res.scaleFactor === 'number' ? res.scaleFactor : 1
      const monitors = Array.isArray(res.monitors)
        ? res.monitors as Array<{ bounds: Bounds, workArea?: Bounds, isPrimary: boolean }>
        : []
      return {
        available: true,
        platform: 'win32',
        logicalWidth: typeof res.width === 'number' ? res.width : undefined,
        logicalHeight: typeof res.height === 'number' ? res.height : undefined,
        pixelWidth: typeof res.width === 'number' ? res.width : undefined,
        pixelHeight: typeof res.height === 'number' ? res.height : undefined,
        scaleFactor,
        isRetina: scaleFactor > 1,
        displayCount: monitors.length || 1,
        displays: monitors.map((m, idx) => ({
          displayId: idx,
          isMain: Boolean(m.isPrimary),
          isBuiltIn: false,
          bounds: m.bounds,
          visibleBounds: m.workArea ?? m.bounds,
          scaleFactor,
          pixelWidth: m.bounds.width,
          pixelHeight: m.bounds.height,
        })),
      }
    },
    getPermissionInfo: async (): Promise<PermissionInfo> => ({
      screenRecording: { status: 'granted', target: 'win32-dxgi', note: 'Desktop capture available via DXGI Desktop Duplication with GDI BitBlt fallback' },
      accessibility: { status: 'granted', target: 'win32-uia', note: 'Native IUIAutomation available in session' },
      automationToSystemEvents: { status: 'unsupported', target: 'win32', note: 'macOS System Events not used on Windows' },
    }),
    observeWindows: async (request): Promise<WindowObservation> => {
      const res = await rpc('observe_windows', {
        limit: request.limit ?? 24,
        ...(request.app ? { app: request.app } : {}),
      })
      const rawWindows = Array.isArray(res.windows) ? res.windows as Array<Record<string, unknown>> : []
      return {
        frontmostAppName: typeof res.frontmostAppName === 'string' ? res.frontmostAppName : undefined,
        frontmostWindowTitle: typeof res.frontmostWindowTitle === 'string' ? res.frontmostWindowTitle : undefined,
        windows: rawWindows.map(w => ({
          id: String(w.id ?? ''),
          appName: String(w.appName ?? 'unknown'),
          title: typeof w.title === 'string' ? w.title : undefined,
          bounds: w.bounds as Bounds | undefined,
          ownerPid: typeof w.pid === 'number' ? w.pid : undefined,
          isOnScreen: Boolean(w.isOnScreen),
        })),
        observedAt: new Date().toISOString(),
        provenance: { backend: 'windows-native', elapsedMs: res.elapsedMs },
      }
    },
    captureAXTree: async (request = {}): Promise<AXSnapshot> => {
      const res = await rpc('capture_uia', {
        ...(request.pid ? { pid: request.pid } : {}),
        maxDepth: request.maxDepth ?? 6,
        maxNodes: request.maxNodes ?? 120,
      })
      const snapshotId = `uia_${nextSnapshotId++}`
      const uidToNode = new Map<string, AXNode>()
      const rootRaw = (res.root as NativeUiaNode | undefined) ?? { role: 'AXWindow', children: [] }
      const root = mapUiaTree(rootRaw, snapshotId, uidToNode, { n: 0 })
      return {
        snapshotId,
        pid: typeof res.pid === 'number' ? res.pid : 0,
        appName: typeof res.appName === 'string' ? res.appName : 'unknown',
        root,
        uidToNode,
        capturedAt: new Date().toISOString(),
        maxDepth: typeof res.maxDepth === 'number' ? res.maxDepth : 6,
        truncated: Boolean(res.truncated),
      }
    },
    takeScreenshot: async (request: ScreenshotRequest, callOptions?: ExecutorCallOptions): Promise<ScreenshotArtifact> => {
      const outPath = join(config.screenshotsDir, `${Date.now()}-${request.label || 'screen'}.png`)
      const roiBounds = request.roiBounds ?? callOptions?.targetWindowContext?.windowBounds
      const res = await rpc('screenshot', {
        outPath,
        deltaOnly: Boolean(request.deltaOnly),
        lastDigest: lastScreenshotDigest,
        ...(roiBounds ? { roiBounds } : {}),
      })
      const digest = typeof res.digest === 'string' ? res.digest : undefined
      const unchanged = Boolean(res.unchanged)
      const backend = typeof res.backend === 'string' ? res.backend : 'windows-native'
      const dirtyRects = Array.isArray(res.dirtyRects) ? res.dirtyRects as Bounds[] : []
      const dirtyAreaRatio = typeof res.dirtyAreaRatio === 'number' ? res.dirtyAreaRatio : undefined
      if (digest)
        lastScreenshotDigest = digest
      const resolvedPath = unchanged && lastScreenshotPath
        ? lastScreenshotPath
        : (typeof res.path === 'string' ? res.path : outPath)
      if (!unchanged && resolvedPath)
        lastScreenshotPath = resolvedPath
      let dataBase64 = ''
      if (!unchanged && resolvedPath) {
        const bytes = await readFile(resolvedPath).catch(() => undefined)
        if (bytes)
          dataBase64 = bytes.toString('base64')
      }
      return {
        dataBase64,
        mimeType: 'image/png',
        path: resolvedPath,
        width: typeof res.width === 'number' ? res.width : undefined,
        height: typeof res.height === 'number' ? res.height : undefined,
        capturedAt: new Date().toISOString(),
        unchanged,
        backend,
        dirtyRects,
        dirtyAreaRatio,
        digest,
        executionTargetMode: 'local-windowed',
        sourceHostName: hostname(),
        note: unchanged
          ? `unchanged backend=${backend} digest=${digest ?? ''} dirtyRects=${dirtyRects.length}`
          : `windows-native ${backend} dirtyRects=${dirtyRects.length} elapsedMs=${String(res.elapsedMs ?? '')}`,
      }
    },
    openApp: async (input: OpenAppActionInput): Promise<ExecutorActionResult> => {
      await rpc('focus_app', { app: input.app })
      return actionResult([`focused existing app ${input.app} via windows-native`])
    },
    focusApp: async (input: FocusAppActionInput): Promise<ExecutorActionResult> => {
      await rpc('focus_app', { app: input.app })
      return actionResult([`focused app ${input.app} via windows-native`])
    },
    click: async (input: ClickActionInput & { pointerTrace: PointerTracePoint[] }, callOptions): Promise<ExecutorActionResult> => {
      const expectedForeground = buildExpectedForeground(callOptions)
      await rpc('click', {
        x: input.x,
        y: input.y,
        button: input.button ?? 'left',
        clickCount: input.clickCount ?? 1,
        ...(expectedForeground ? { expectedForeground } : {}),
      })
      return actionResult([`clicked (${input.x}, ${input.y}) via atomic windows-native SendInput`])
    },
    typeText: async (input: TypeTextActionInput, callOptions): Promise<ExecutorActionResult> => {
      const expectedForeground = buildExpectedForeground(callOptions)
      await rpc('type_text', {
        text: input.text,
        pressEnter: Boolean(input.pressEnter),
        ...(expectedForeground ? { expectedForeground } : {}),
      })
      return actionResult([`typed ${input.text.length} chars via atomic windows-native SendInput`])
    },
    pressKeys: async (input: PressKeysActionInput, callOptions): Promise<ExecutorActionResult> => {
      const expectedForeground = buildExpectedForeground(callOptions)
      await rpc('press_keys', {
        keys: input.keys,
        ...(expectedForeground ? { expectedForeground } : {}),
      })
      return actionResult([`pressed keys [${input.keys.join('+')}] via atomic windows-native SendInput`])
    },
    scroll: async (input: ScrollActionInput, callOptions): Promise<ExecutorActionResult> => {
      const expectedForeground = buildExpectedForeground(callOptions)
      const res = await rpc('scroll', {
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY ?? 0,
        ...(expectedForeground ? { expectedForeground } : {}),
      })
      const pinned = Boolean(res.cursorPinned)
      return actionResult([`scrolled (${input.deltaX ?? 0}, ${input.deltaY ?? 0}) via atomic windows-native SendInput${pinned ? ' (cursorPinned=true)' : ''}`])
    },
    wait: async (input: WaitActionInput): Promise<ExecutorActionResult> => {
      await delay(Math.max(0, input.durationMs ?? 200))
      return actionResult([`waited ${input.durationMs ?? 200}ms`])
    },
    close: async () => {
      const proc = child
      child = undefined
      rl?.close()
      rl = undefined
      rejectAllPending(new WindowsNativeExecutorError('daemon_closed', 'windows-native executor closed'))
      if (proc && !proc.killed && proc.exitCode === null) {
        proc.stdin.end()
        proc.kill('SIGTERM')
      }
    },
  }
}

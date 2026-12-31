import type { ApprovalMode, Bounds, ComputerUseConfig, DisplaySize, ExecutorKind } from './types'

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cwd, env, platform } from 'node:process'

import { waylandCaptureTimeoutMs } from '@proj-airi/stage-shared/computer-use'

const defaultDeniedApps = [
  '1password',
  'keychain',
  'system settings',
  'activity monitor',
  'airi',
]

const defaultOpenableApps = [
  'Finder',
  'Terminal',
  'Cursor',
  'Visual Studio Code',
  'Google Chrome',
]

const DISPLAY_SIZE_RE = /^(\d+)x(\d+)$/i
const HOME_PREFIX_RE = /^~(?=\/|$)/

function normalizeHomePathToken(value: string) {
  return value.replace(HOME_PREFIX_RE, '$HOME')
}

function resolveDefaultWindowsNativeBin(): string | undefined {
  const candidates = [
    join('services', 'computer-use-native', 'target', 'release', 'computer-use-native.exe'),
    join('tools', 'computer-use-native', 'computer-use-native.exe'),
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of candidates) {
      const full = join(dir, rel)
      if (existsSync(full))
        return full
    }
  }
  return undefined
}

function resolveDefaultOpenableApps(executor: ExecutorKind, hostPlatform: NodeJS.Platform) {
  if (executor === 'auv' || executor === 'auv-wayland') {
    return []
  }

  if (executor === 'windows-native') {
    return ['Windows Terminal', 'Visual Studio Code', 'Google Chrome', 'Notepad']
  }

  if (executor === 'linux-x11') {
    return ['Terminal', 'Visual Studio Code', 'Google Chrome']
  }

  if (executor === 'macos-local') {
    return defaultOpenableApps
  }

  if (hostPlatform === 'darwin') {
    return defaultOpenableApps
  }

  if (hostPlatform === 'win32') {
    return ['Windows Terminal', 'Visual Studio Code', 'Google Chrome']
  }

  return ['Terminal', 'Visual Studio Code', 'Google Chrome']
}

function resolveDefaultTerminalShell(hostPlatform: NodeJS.Platform) {
  if (hostPlatform === 'win32') {
    return 'powershell.exe'
  }

  if (hostPlatform === 'linux') {
    return 'bash'
  }

  return 'zsh'
}

function parseBoolean(value: string | undefined, fallback: boolean) {
  if (value == null)
    return fallback

  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized))
    return true
  if (['0', 'false', 'no', 'off'].includes(normalized))
    return false
  return fallback
}

function parseInteger(value: string | undefined, fallback: number) {
  if (!value)
    return fallback

  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseList(value: string | undefined, fallback: string[] = []) {
  if (!value)
    return fallback

  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

function parseBounds(value: string | undefined): Bounds | undefined {
  if (!value)
    return undefined

  const parts = value.split(',').map(item => Number.parseFloat(item.trim()))
  if (parts.length !== 4 || parts.some(item => !Number.isFinite(item))) {
    throw new Error(`invalid COMPUTER_USE_ALLOWED_BOUNDS: ${value}`)
  }

  const [x, y, width, height] = parts
  if (width <= 0 || height <= 0) {
    throw new Error(`invalid COMPUTER_USE_ALLOWED_BOUNDS dimensions: ${value}`)
  }

  return { x, y, width, height }
}

function parseExecutor(value: string | undefined): ExecutorKind {
  if (value === 'auv' || value === 'auv-wayland' || value === 'linux-x11' || value === 'macos-local' || value === 'windows-native')
    return value
  return 'dry-run'
}

function parseApprovalMode(value: string | undefined): ApprovalMode {
  if (value === 'never' || value === 'all' || value === 'actions')
    return value
  return 'actions'
}

function parseDisplaySize(value: string | undefined, fallback: DisplaySize): DisplaySize {
  if (!value)
    return fallback

  const match = value.trim().match(DISPLAY_SIZE_RE)
  if (!match) {
    throw new Error(`invalid COMPUTER_USE_REMOTE_DISPLAY_SIZE: ${value}`)
  }

  const width = Number.parseInt(match[1], 10)
  const height = Number.parseInt(match[2], 10)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`invalid COMPUTER_USE_REMOTE_DISPLAY_SIZE dimensions: ${value}`)
  }

  return { width, height }
}

function inferPortFromUrl(value: string | undefined) {
  if (!value)
    return undefined

  try {
    const url = new URL(value)
    if (url.port)
      return Number.parseInt(url.port, 10)

    return url.protocol === 'https:' ? 443 : 80
  }
  catch {
    return undefined
  }
}

export function resolveComputerUseConfig(): ComputerUseConfig {
  const hostPlatform = platform
  const executor = parseExecutor(env.COMPUTER_USE_EXECUTOR)
  const configuredTimeout = env.COMPUTER_USE_TIMEOUT_MS
  const sessionRoot = env.COMPUTER_USE_SESSION_ROOT?.trim() || join(cwd(), '.computer-use-mcp')
  const launchHostProcess = env.COMPUTER_USE_LAUNCH_HOST_PROCESS?.trim()
    || env.TERM_PROGRAM?.trim()
    || env.SHELL?.split('/').at(-1)
    || 'node'
  const permissionChainHint = env.COMPUTER_USE_PERMISSION_CHAIN_HINT?.trim() || (() => {
    switch (executor) {
      case 'linux-x11': return `${launchHostProcess} -> ssh -> remote desktop-runner`
      case 'macos-local': return `${launchHostProcess} -> swift/quartz + open`
      case 'auv': return `${launchHostProcess} -> AUV daemon -> local Windows Runner`
      case 'auv-wayland': return `${launchHostProcess} -> AUV daemon -> local Wayland Runner`
      case 'windows-native': return `${launchHostProcess} -> computer-use-native (Win32 UIA/DXGI/SendInput)`
      default: return `${launchHostProcess} -> local dry-run`
    }
  })()

  const remoteSshHost = env.COMPUTER_USE_REMOTE_SSH_HOST?.trim() || undefined
  const remoteSshUser = env.COMPUTER_USE_REMOTE_SSH_USER?.trim() || undefined
  const remoteDisplaySize = parseDisplaySize(env.COMPUTER_USE_REMOTE_DISPLAY_SIZE, {
    width: 1280,
    height: 720,
  })
  const remoteObservationBaseUrl = env.COMPUTER_USE_REMOTE_OBSERVATION_BASE_URL?.trim() || undefined
  const inferredObservationPort = inferPortFromUrl(remoteObservationBaseUrl)
  const remoteObservationServePort = env.COMPUTER_USE_REMOTE_OBSERVATION_SERVE_PORT?.trim()
    ? parseInteger(env.COMPUTER_USE_REMOTE_OBSERVATION_SERVE_PORT, 8765)
    : remoteObservationBaseUrl
      ? inferredObservationPort || 8765
      : undefined

  const requireSessionTagForMutatingActions = parseBoolean(
    env.COMPUTER_USE_REQUIRE_SESSION_TAG_FOR_MUTATIONS,
    executor === 'linux-x11',
  )
  const requireAllowedBoundsForMutatingActions = parseBoolean(
    env.COMPUTER_USE_REQUIRE_ALLOWED_BOUNDS_FOR_MUTATIONS,
    executor === 'linux-x11',
  )
  const requireCoordinateAlignmentForMutatingActions = parseBoolean(
    env.COMPUTER_USE_REQUIRE_COORDINATE_ALIGNMENT_FOR_MUTATIONS,
    executor === 'linux-x11',
  )

  return {
    sessionRoot,
    screenshotsDir: join(sessionRoot, 'screenshots'),
    auditLogPath: join(sessionRoot, 'audit.jsonl'),
    executor,
    approvalMode: parseApprovalMode(env.COMPUTER_USE_APPROVAL_MODE),
    defaultCaptureAfter: parseBoolean(env.COMPUTER_USE_DEFAULT_CAPTURE_AFTER, true),
    maxPendingActions: parseInteger(env.COMPUTER_USE_MAX_PENDING_ACTIONS, 24),
    allowedBounds: parseBounds(env.COMPUTER_USE_ALLOWED_BOUNDS),
    allowApps: parseList(env.COMPUTER_USE_ALLOW_APPS),
    denyApps: parseList(env.COMPUTER_USE_DENY_APPS, defaultDeniedApps),
    denyWindowTitles: parseList(env.COMPUTER_USE_DENY_WINDOW_TITLES),
    openableApps: parseList(env.COMPUTER_USE_OPENABLE_APPS, resolveDefaultOpenableApps(executor, hostPlatform)),
    timeoutMs: parseInteger(configuredTimeout, 15_000),
    screenshotTimeoutMs: executor === 'auv-wayland' ? parseInteger(configuredTimeout, waylandCaptureTimeoutMs) : undefined,
    sessionTag: env.COMPUTER_USE_SESSION_TAG?.trim() || undefined,
    launchHostProcess,
    permissionChainHint,
    requireSessionTagForMutatingActions,
    requireAllowedBoundsForMutatingActions,
    requireCoordinateAlignmentForMutatingActions,
    terminalShell: env.COMPUTER_USE_TERMINAL_SHELL?.trim()
      || (hostPlatform === 'win32'
        ? resolveDefaultTerminalShell(hostPlatform)
        : (env.SHELL?.trim() || resolveDefaultTerminalShell(hostPlatform))),
    remoteSshHost,
    remoteSshUser,
    remoteSshPort: parseInteger(env.COMPUTER_USE_REMOTE_SSH_PORT, 22),
    remoteRunnerCommand: normalizeHomePathToken(env.COMPUTER_USE_REMOTE_RUNNER_COMMAND?.trim() || '$HOME/.local/bin/airi-desktop-runner'),
    remoteDisplaySize,
    remoteObservationBaseUrl,
    remoteObservationServePort,
    remoteObservationToken: env.COMPUTER_USE_REMOTE_OBSERVATION_TOKEN?.trim() || undefined,
    auv: {
      binaryPath: env.COMPUTER_USE_AUV_BINARY_PATH?.trim() || undefined,
      storeRoot: env.COMPUTER_USE_AUV_STORE_ROOT?.trim() || join(sessionRoot, 'auv'),
      startupTimeoutMs: parseInteger(env.COMPUTER_USE_AUV_STARTUP_TIMEOUT_MS, 10_000),
      shutdownTimeoutMs: parseInteger(env.COMPUTER_USE_AUV_SHUTDOWN_TIMEOUT_MS, 5_000),
    },
    windowsNative: {
      binaryPath: env.COMPUTER_USE_NATIVE_BIN?.trim() || resolveDefaultWindowsNativeBin(),
      startupTimeoutMs: parseInteger(env.COMPUTER_USE_NATIVE_STARTUP_TIMEOUT_MS, 10_000),
    },
    browserDomBridge: {
      enabled: parseBoolean(env.COMPUTER_USE_BROWSER_DOM_BRIDGE_ENABLED, true),
      host: env.COMPUTER_USE_BROWSER_DOM_BRIDGE_HOST?.trim() || '127.0.0.1',
      port: parseInteger(env.COMPUTER_USE_BROWSER_DOM_BRIDGE_PORT, 8765),
      requestTimeoutMs: parseInteger(env.COMPUTER_USE_BROWSER_DOM_BRIDGE_TIMEOUT_MS, 10_000),
    },
    binaries: {
      swift: env.COMPUTER_USE_SWIFT_BINARY?.trim() || 'swift',
      osascript: env.COMPUTER_USE_OSASCRIPT_BINARY?.trim() || 'osascript',
      screencapture: env.COMPUTER_USE_SCREENSHOT_BINARY?.trim() || 'screencapture',
      pbcopy: env.COMPUTER_USE_PBCOPY_BINARY?.trim() || 'pbcopy',
      pbpaste: env.COMPUTER_USE_PBPASTE_BINARY?.trim() || 'pbpaste',
      ssh: env.COMPUTER_USE_SSH_BINARY?.trim() || 'ssh',
      tar: env.COMPUTER_USE_TAR_BINARY?.trim() || 'tar',
      open: env.COMPUTER_USE_OPEN_BINARY?.trim() || 'open',
    },
  }
}

import { afterEach, describe, expect, it } from 'vitest'

import { resolveComputerUseConfig } from './config'

const originalEnv = { ...process.env }

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key]
    }
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value
  }
})

describe('resolveComputerUseConfig', () => {
  // https://github.com/moeru-ai/airi/pull/3658
  it('defaults only Wayland screenshots to the Portal deadline and accepts an explicit timeout', () => {
    process.env.COMPUTER_USE_EXECUTOR = 'auv-wayland'
    delete process.env.COMPUTER_USE_TIMEOUT_MS
    expect(resolveComputerUseConfig()).toMatchObject({ timeoutMs: 15_000, screenshotTimeoutMs: 120_000 })

    process.env.COMPUTER_USE_TIMEOUT_MS = '15000'
    expect(resolveComputerUseConfig()).toMatchObject({ timeoutMs: 15_000, screenshotTimeoutMs: 15_000 })
  })

  it('parses remote linux-x11 settings from env', () => {
    process.env.COMPUTER_USE_EXECUTOR = 'linux-x11'
    process.env.COMPUTER_USE_REMOTE_SSH_HOST = '192.0.2.10'
    process.env.COMPUTER_USE_REMOTE_SSH_USER = 'airi'
    process.env.COMPUTER_USE_REMOTE_SSH_PORT = '2201'
    process.env.COMPUTER_USE_REMOTE_RUNNER_COMMAND = '~/.local/bin/custom-runner'
    process.env.COMPUTER_USE_REMOTE_DISPLAY_SIZE = '1366x768'
    process.env.COMPUTER_USE_REMOTE_OBSERVATION_BASE_URL = 'http://192.0.2.10:8765/observations'
    process.env.COMPUTER_USE_REMOTE_OBSERVATION_TOKEN = 'observation-token'
    process.env.COMPUTER_USE_ALLOWED_BOUNDS = '0,0,1366,768'

    const config = resolveComputerUseConfig()

    expect(config.executor).toBe('linux-x11')
    expect(config.remoteSshHost).toBe('192.0.2.10')
    expect(config.remoteSshUser).toBe('airi')
    expect(config.remoteSshPort).toBe(2201)
    expect(config.remoteRunnerCommand).toBe('$HOME/.local/bin/custom-runner')
    expect(config.remoteDisplaySize).toEqual({
      width: 1366,
      height: 768,
    })
    expect(config.remoteObservationBaseUrl).toBe('http://192.0.2.10:8765/observations')
    expect(config.remoteObservationServePort).toBe(8765)
    expect(config.remoteObservationToken).toBe('observation-token')
    expect(config.allowedBounds).toEqual({
      x: 0,
      y: 0,
      width: 1366,
      height: 768,
    })
    expect(config.permissionChainHint).toContain('ssh -> remote desktop-runner')
    expect(config.requireAllowedBoundsForMutatingActions).toBe(true)
  })

  it('defaults macos-local to deny-only window policy and local shell runner settings', () => {
    process.env.COMPUTER_USE_EXECUTOR = 'macos-local'

    const config = resolveComputerUseConfig()

    expect(config.executor).toBe('macos-local')
    expect(config.openableApps).toEqual(['Finder', 'Terminal', 'Cursor', 'Visual Studio Code', 'Google Chrome'])
    expect(config.denyApps).toContain('airi')
    expect(config.terminalShell).toBeTruthy()
    expect(config.permissionChainHint).toContain('swift/quartz + open')
    expect(config.requireAllowedBoundsForMutatingActions).toBe(false)
    expect(config.requireCoordinateAlignmentForMutatingActions).toBe(false)
    expect(config.binaries.pbcopy).toBe('pbcopy')
    expect(config.binaries.pbpaste).toBe('pbpaste')
  })

  it('enables the browser dom bridge by default and respects overrides', () => {
    process.env.COMPUTER_USE_BROWSER_DOM_BRIDGE_PORT = '8876'
    process.env.COMPUTER_USE_BROWSER_DOM_BRIDGE_TIMEOUT_MS = '4500'

    const config = resolveComputerUseConfig()

    expect(config.browserDomBridge.enabled).toBe(true)
    expect(config.browserDomBridge.host).toBe('127.0.0.1')
    expect(config.browserDomBridge.port).toBe(8876)
    expect(config.browserDomBridge.requestTimeoutMs).toBe(4500)
  })

  it.runIf(process.platform === 'win32')('ignores a POSIX SHELL on Windows but honors the Terminal override', () => {
    process.env.SHELL = '/bin/zsh'
    delete process.env.COMPUTER_USE_TERMINAL_SHELL
    expect(resolveComputerUseConfig().terminalShell).toBe('powershell.exe')

    process.env.COMPUTER_USE_TERMINAL_SHELL = 'pwsh.exe'
    expect(resolveComputerUseConfig().terminalShell).toBe('pwsh.exe')
  })

  it('configures the real AUV Windows executor and its owned store', () => {
    process.env.COMPUTER_USE_EXECUTOR = 'auv'

    const config = resolveComputerUseConfig()

    expect(config.executor).toBe('auv')
    expect(config.openableApps).toEqual([])
    expect(config.permissionChainHint).toContain('AUV daemon -> local Windows Runner')
    expect(config.auv.storeRoot).toContain('auv')
    expect(config.auv.startupTimeoutMs).toBe(10_000)
  })
})

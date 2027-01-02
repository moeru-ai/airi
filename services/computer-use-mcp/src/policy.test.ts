import type { ComputerUseConfig } from './types'

import { describe, expect, it } from 'vitest'

import { evaluateActionPolicy } from './policy'
import { createTestConfig } from './test-fixtures'

const baseConfig: ComputerUseConfig = createTestConfig({
  executor: 'dry-run',
  permissionChainHint: 'Terminal -> local dry-run',
  denyApps: ['airi'],
  requireAllowedBoundsForMutatingActions: false,
  requireCoordinateAlignmentForMutatingActions: false,
  requireSessionTagForMutatingActions: false,
})

describe('evaluateActionPolicy', () => {
  it('requires approval for mutating ui actions in actions mode', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'click',
        input: {
          x: 10,
          y: 12,
        },
      },
      config: baseConfig,
      context: {
        available: true,
        appName: 'Finder',
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(true)
    expect(decision.requiresApproval).toBe(true)
  })

  it('requires approval for terminal execution in actions mode', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'terminal_exec',
        input: {
          command: 'pwd',
        },
      },
      config: {
        ...baseConfig,
        approvalMode: 'actions',
      },
      context: {
        available: false,
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(true)
    expect(decision.requiresApproval).toBe(true)
    expect(decision.riskLevel).toBe('high')
  })

  it('skips approval for terminal execution in never mode', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'terminal_exec',
        input: {
          command: 'pwd',
        },
      },
      config: {
        ...baseConfig,
        approvalMode: 'never',
      },
      context: {
        available: false,
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(true)
    expect(decision.requiresApproval).toBe(false)
    expect(decision.riskLevel).toBe('high')
  })

  it('treats secret env reads as high-risk but non-mutating', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'secret_read_env_value',
        input: {
          filePath: '/workspace/airi/.env',
          keys: ['DISCORD_BOT_TOKEN'],
        },
      },
      config: {
        ...baseConfig,
        approvalMode: 'actions',
      },
      context: {
        available: false,
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(true)
    expect(decision.requiresApproval).toBe(true)
    expect(decision.riskLevel).toBe('high')
  })

  it('denies sensitive foreground apps for ui actions', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'press_keys',
        input: {
          keys: ['command', 'l'],
        },
      },
      config: baseConfig,
      context: {
        available: true,
        appName: 'AIRI',
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasons[0]).toContain('foreground app denied')
  })

  it('denies browser DOM writes against the same denyApps list', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'browser_dom_click',
        input: {
          selector: '#submit',
        },
      },
      config: {
        ...baseConfig,
        denyApps: ['chrome'],
      },
      context: {
        available: true,
        appName: 'Google Chrome',
        windowTitle: 'Example',
        platform: 'win32',
      },
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasons[0]).toContain('foreground app denied')
  })

  it('denies browser DOM writes against denyWindowTitles', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'browser_dom_set_input_value',
        input: {
          selector: '#password',
          value: 'secret',
        },
      },
      config: {
        ...baseConfig,
        denyWindowTitles: ['password manager'],
      },
      context: {
        available: true,
        appName: 'Google Chrome',
        windowTitle: 'Password Manager',
        platform: 'win32',
      },
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasons[0]).toContain('foreground window denied')
  })

  it('denies opening apps outside the configured openable list', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'open_app',
        input: {
          app: 'Safari',
        },
      },
      config: baseConfig,
      context: {
        available: false,
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasons[0]).toContain('COMPUTER_USE_OPENABLE_APPS')
  })

  it('allows focus_app on windows-native for non-denied running apps with approval while still denying denyApps and unconfigured open_app', () => {
    const config = createTestConfig({
      executor: 'windows-native',
      openableApps: ['Google Chrome', 'Notepad'],
      denyApps: ['1password'],
      approvalMode: 'actions',
    })
    const context = { available: true, appName: 'electron.exe', platform: 'win32' as const }
    const focusAllowed = evaluateActionPolicy({
      action: { kind: 'focus_app', input: { app: 'AiriDemoNotes.exe' } },
      config,
      context,
    })
    expect(focusAllowed.allowed).toBe(true)
    expect(focusAllowed.requiresApproval).toBe(true)

    const focusDenied = evaluateActionPolicy({
      action: { kind: 'focus_app', input: { app: '1Password.exe' } },
      config,
      context,
    })
    expect(focusDenied.allowed).toBe(false)

    const openDenied = evaluateActionPolicy({
      action: { kind: 'open_app', input: { app: 'AiriDemoNotes.exe' } },
      config,
      context,
    })
    expect(openDenied.allowed).toBe(false)
    expect(openDenied.reasons[0]).toContain('COMPUTER_USE_OPENABLE_APPS')
  })

  it('allows app aliases when the canonical app is configured', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'open_app',
        input: {
          app: 'VS Code',
        },
      },
      config: baseConfig,
      context: {
        available: false,
        platform: 'darwin',
      },
    })

    expect(decision.allowed).toBe(true)
  })

  it('denies app actions on the legacy linux-x11 executor', () => {
    const decision = evaluateActionPolicy({
      action: {
        kind: 'focus_app',
        input: {
          app: 'Terminal',
        },
      },
      config: {
        ...baseConfig,
        executor: 'linux-x11',
      },
      context: {
        available: false,
        platform: 'linux',
      },
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasons[0]).toContain('linux-x11 executor does not support app open/focus actions')
  })
})

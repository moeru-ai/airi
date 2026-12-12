import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostRuntime } from './runtime'

const command = vi.hoisted(() => vi.fn<(file: string, args: string[]) => string>())
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (file: string, args: string[], _options: object, callback: (error: Error | null, stdout: string) => void) => {
      try {
        callback(null, command(file, args))
      }
      catch (error) {
        callback(error instanceof Error ? error : new Error('failed'), '')
      }
      return new actual.ChildProcess()
    },
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  command.mockReset()
})

describe('host Docker boundary', () => {
  it('reuses a healthy container without replacing its image or environment', async () => {
    command.mockImplementation((_file, args) => args.includes('inspect') ? JSON.stringify({ Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } }) : 'abc123')
    const host = new HostRuntime('/home/user/airi')
    await host.start('api', () => {})
    expect(command.mock.calls.every(([file]) => file === 'docker')).toBe(true)
    expect(command.mock.calls.some(([, args]) => args.includes('up') || args.includes('start'))).toBe(false)
  })

  it('accepts a completed initializer and rejects its failed exit immediately', async () => {
    command.mockImplementation((_file, args) => args.includes('inspect') ? JSON.stringify({ Status: 'exited', ExitCode: 0 }) : 'abc123')
    const host = new HostRuntime('/home/user/airi')
    await expect(host.start('rustfs-init', () => {})).resolves.toBeUndefined()
    command.mockImplementation((_file, args) => args.includes('inspect') ? JSON.stringify({ Status: 'exited', ExitCode: 1 }) : 'abc123')
    await expect(host.check('rustfs-init')).rejects.toThrow('initializer-failed')
  })

  it('creates only the requested service without Compose dependency startup', async () => {
    command.mockImplementation((_file, args) => {
      if (args.includes('inspect'))
        return JSON.stringify({ Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } })
      if (args.includes('up'))
        return ''
      return command.mock.calls.some(([, call]) => call.includes('up')) ? 'abc123' : ''
    })
    await new HostRuntime('/home/user/airi').start('db', () => {})
    expect(command).toHaveBeenCalledWith('docker', ['compose', '-f', '/home/user/airi/server/docker-compose.yaml', 'up', '-d', '--no-deps', '--build', 'db'])
  })

  it('stops immediately on an unhealthy or stopped service', async () => {
    command.mockImplementation((_file, args) => args.includes('inspect') ? JSON.stringify({ Status: 'running', ExitCode: 0, Health: { Status: 'unhealthy' } }) : 'abc123')
    const host = new HostRuntime('/home/user/airi')
    await expect(host.start('db', () => {})).rejects.toThrow('container-unhealthy')
    command.mockImplementation((_file, args) => args.includes('inspect') ? JSON.stringify({ Status: 'exited', ExitCode: 1 }) : 'abc123')
    await expect(host.check('api')).rejects.toThrow('container-stopped')
  })

  it('rejects ambiguous container identity and sanitizes process failures', async () => {
    command.mockReturnValue('abc123\ndef456')
    await expect(new HostRuntime('/home/user/airi').check('api')).rejects.toThrow('container-identity')
    command.mockImplementation(() => {
      throw new Error('private command output')
    })
    await expect(new HostRuntime('/home/user/airi').check('api')).rejects.toThrow('docker-failed')
  })
})

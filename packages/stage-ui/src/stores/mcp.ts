import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('mcp', 'connected')
defineDeviceSetting('mcp', 'server-cmd')
defineDeviceSetting('mcp', 'server-args')

export const useMcpStore = defineStore('mcp', () => {
  const serverCmd = useDeviceSetting<string>('mcp.server-cmd', '')
  const serverArgs = useDeviceSetting<string>('mcp.server-args', '')
  /** Whether an MCP server runs. The desktop app sets it, and device storage carries it to every window. */
  const connected = useDeviceSetting<boolean>('mcp.connected', false)

  function resetState() {
    serverCmd.reset()
    serverArgs.reset()
    connected.reset()
  }

  return {
    serverCmd,
    serverArgs,
    connected,
    resetState,
  }
})

import { useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const useMcpStore = defineStore('mcp', () => {
  const serverCmd = useDeviceSetting<string>('integrations/mcp.server-cmd', '')
  const serverArgs = useDeviceSetting<string>('integrations/mcp.server-args', '')
  /** Whether an MCP server runs. The desktop app sets it, and device storage carries it to every window. */
  const connected = useDeviceSetting<boolean>('integrations/mcp.connected', false)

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

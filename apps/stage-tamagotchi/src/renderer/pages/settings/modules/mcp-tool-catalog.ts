import type { McpToolExposureMode } from '@proj-airi/stage-ui/types/mcp'

import type { ElectronMcpToolDescriptor } from '../../../../shared/eventa'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'
import { onScopeDispose, shallowRef } from 'vue'

import { electronMcpListTools, electronMcpToolsChanged } from '../../../../shared/eventa'

export function resolveToolExposure(tool: ElectronMcpToolDescriptor, configured?: McpToolExposureMode): McpToolExposureMode {
  if (tool.defaultExposure === 'disabled' || configured === 'disabled')
    return 'disabled'
  if (configured)
    return tool.serverName === bundledTerminalServerName ? configured : 'router-only'
  // Re-enabling removes the override while the running server still reports the saved disabled state.
  if (tool.exposure === 'disabled')
    return tool.defaultExposure ?? 'disabled'
  return tool.exposure ?? 'router-only'
}

export function useMcpToolCatalog() {
  const invokeListTools = useElectronEventaInvoke(electronMcpListTools)
  const availableTools = shallowRef<ElectronMcpToolDescriptor[]>([])
  const catalogError = shallowRef('')
  let latest = 0

  async function refreshToolCatalog() {
    const request = ++latest
    try {
      const tools = await invokeListTools(undefined)
      if (request === latest) {
        availableTools.value = tools
        catalogError.value = ''
      }
    }
    catch (error) {
      if (request === latest)
        throw error
    }
  }

  const unsubscribe = useElectronEventaContext().value.on(electronMcpToolsChanged, () => {
    return refreshToolCatalog().catch((error) => {
      catalogError.value = errorMessageFrom(error) ?? 'Unknown error'
    })
  })
  onScopeDispose(() => {
    latest++
    unsubscribe()
  })

  return { availableTools, catalogError, refreshToolCatalog }
}

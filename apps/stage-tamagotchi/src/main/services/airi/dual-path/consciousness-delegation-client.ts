import type { WebContents } from 'electron'

import type {
  DualPathConsultConsciousnessPayload,
  DualPathConsultConsciousnessResponse,
} from '../../../../shared/eventa/dual-path'

import { defineInvoke } from '@moeru/eventa'
import { BrowserWindow } from 'electron'

import { electronDualPathConsultConsciousness } from '../../../../shared/eventa/dual-path'
import { createWindowContext } from '../../../libs/electron/window-context'

export function consultConsciousnessForDelegation(getRuntime: () => WebContents | undefined) {
  return async (
    request: DualPathConsultConsciousnessPayload,
    signal?: AbortSignal,
  ): Promise<DualPathConsultConsciousnessResponse> => {
    const sender = getRuntime()
    const window = sender && !sender.isDestroyed() ? BrowserWindow.fromWebContents(sender) : null
    if (!window || window.isDestroyed())
      throw new Error('AIRI main window is not available for Consciousness delegation.')
    const { context, dispose } = createWindowContext(window)
    try {
      const result = await defineInvoke(context, electronDualPathConsultConsciousness)(request, signal ? { signal } : undefined)
      if (!result || typeof result.text !== 'string')
        throw new Error('AIRI Consciousness delegation returned an invalid response.')
      return result
    }
    finally {
      await dispose()
    }
  }
}

import type { WebContents } from 'electron'

import type { McpResourceReceipt, McpResourceUpdate } from '../../../../shared/eventa/mcp-resources'

import { defineInvoke } from '@moeru/eventa'
import { BrowserWindow } from 'electron'

import * as v from 'valibot'

import { electronMcpResourceUpdated, mcpResourceReceiptSchema } from '../../../../shared/eventa/mcp-resources'
import { createWindowContext } from '../../../libs/electron/window-context'

/** A page that reloads has no handler and never answers, so each delivery needs an end. */
const receiptTimeoutMsec = 10_000

/** Sends an update to the current Stage. It throws unless the Stage confirms, so the caller can keep the update. */
export function deliverResourceUpdate(getStage: () => WebContents | undefined) {
  return async (update: McpResourceUpdate): Promise<McpResourceReceipt> => {
    const stage = getStage()
    const window = stage && !stage.isDestroyed() ? BrowserWindow.fromWebContents(stage) : null
    if (!window || window.isDestroyed())
      throw new Error('The Stage window is not available.')
    const { context, dispose } = createWindowContext(window)
    try {
      const receipt = await defineInvoke(context, electronMcpResourceUpdated)(update, { signal: AbortSignal.timeout(receiptTimeoutMsec) })
      return v.parse(mcpResourceReceiptSchema, receipt)
    }
    finally {
      await dispose()
    }
  }
}

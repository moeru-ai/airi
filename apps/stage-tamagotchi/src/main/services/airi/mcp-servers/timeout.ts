import type { ElectronMcpServerConfig } from '../../../../shared/eventa'

export const MCP_REQUEST_TIMEOUT_MSEC = 10_000
export const MCP_REQUEST_MAX_TOTAL_TIMEOUT_MSEC = 15_000

export function resolveMcpRequestTimeouts(
  serverConfig?: Pick<ElectronMcpServerConfig, 'timeoutMs'>,
  options: { waylandCapture?: boolean, waylandFloorMsec?: number } = {},
) {
  const configured = serverConfig?.timeoutMs
  const hasConfigured = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
  const baseTimeout = hasConfigured ? configured : MCP_REQUEST_TIMEOUT_MSEC
  const waylandFloor = options.waylandFloorMsec ?? MCP_REQUEST_TIMEOUT_MSEC
  const timeout = options.waylandCapture
    ? Math.max(baseTimeout, waylandFloor)
    : baseTimeout
  const maxTotalTimeout = hasConfigured || options.waylandCapture
    ? timeout
    : MCP_REQUEST_MAX_TOTAL_TIMEOUT_MSEC
  return { timeout, maxTotalTimeout }
}

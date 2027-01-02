import type { StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import type { ElectronMcpServerConfig } from '../../../../shared/eventa'

import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { isHttpServerConfig } from '../../../../shared/mcp-config'

export type McpTransport = StdioClientTransport | StreamableHTTPClientTransport

/** Raised stdio frame ceiling for large MCP tool responses such as screenshots. */
export const MCP_STDIO_MAX_BUFFER_SIZE = 64 * 1024 * 1024

/** Creates a transport for a validated server. A scoped caller can restrict HTTP fetch. */
export function createTransport(config: ElectronMcpServerConfig, httpFetch?: StreamableHTTPClientTransportOptions['fetch']): McpTransport {
  if (isHttpServerConfig(config)) {
    return new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: config.headers },
      ...(httpFetch ? { fetch: httpFetch } : {}),
    })
  }

  return new StdioClientTransport({
    command: config.command,
    args: config.args ?? [],
    env: config.env,
    cwd: config.cwd,
    maxBufferSize: MCP_STDIO_MAX_BUFFER_SIZE,
    stderr: 'pipe',
  })
}

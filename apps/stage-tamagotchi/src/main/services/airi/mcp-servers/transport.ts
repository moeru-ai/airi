import type { StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import type { ElectronMcpServerConfig } from '../../../../shared/eventa'

import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { isHttpServerConfig } from '../../../../shared/mcp-config'

export type McpTransport = StdioClientTransport | StreamableHTTPClientTransport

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
    stderr: 'pipe',
  })
}

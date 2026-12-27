import { describe, expect, it } from 'vitest'

import {
  electronMcpHttpServerConfigSchema,
  electronMcpStdioServerConfigSchema,
  MCP_SERVER_TIMEOUT_MAX_MS,
  MCP_SERVER_TIMEOUT_MIN_MS,
} from './mcp-config'

describe('MCP server timeoutMs schema validation (#3962)', () => {
  it('accepts omitted, valid, and boundary timeoutMs values for stdio and http servers', () => {
    expect(electronMcpStdioServerConfigSchema.safeParse({ command: 'node' }).success).toBe(true)
    expect(electronMcpStdioServerConfigSchema.safeParse({ command: 'node', timeoutMs: MCP_SERVER_TIMEOUT_MIN_MS }).success).toBe(true)
    expect(electronMcpStdioServerConfigSchema.safeParse({ command: 'node', timeoutMs: 60_000 }).success).toBe(true)
    expect(electronMcpStdioServerConfigSchema.safeParse({ command: 'node', timeoutMs: MCP_SERVER_TIMEOUT_MAX_MS }).success).toBe(true)

    expect(electronMcpHttpServerConfigSchema.safeParse({ url: 'https://example.com/mcp' }).success).toBe(true)
    expect(electronMcpHttpServerConfigSchema.safeParse({ url: 'https://example.com/mcp', timeoutMs: 30_000 }).success).toBe(true)
  })

  it('rejects non-positive, out-of-range, non-integer, and non-numeric timeoutMs values', () => {
    const invalidValues = [0, -100, MCP_SERVER_TIMEOUT_MIN_MS - 1, MCP_SERVER_TIMEOUT_MAX_MS + 1, 10_000.5, Number.POSITIVE_INFINITY, Number.NaN, '30000']
    for (const timeoutMs of invalidValues) {
      expect(electronMcpStdioServerConfigSchema.safeParse({ command: 'node', timeoutMs }).success).toBe(false)
      expect(electronMcpHttpServerConfigSchema.safeParse({ url: 'https://example.com/mcp', timeoutMs }).success).toBe(false)
    }
  })
})

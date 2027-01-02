import { execPath } from 'node:process'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { describe, expect, it } from 'vitest'

import { createTransport, MCP_STDIO_MAX_BUFFER_SIZE } from './transport'

const LARGE_PAYLOAD_BYTES = 11 * 1024 * 1024

// Minimal MCP stdio server responding with an 11 MiB text block for a single tool call.
const largeServerScript = `
const readline = require('node:readline');
const payload = 'a'.repeat(${LARGE_PAYLOAD_BYTES});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'large-payload-fixture', version: '1.0.0' },
      },
    }) + '\\n');
  }
  else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: payload }],
      },
    }) + '\\n');
  }
});
`

describe('mcp stdio transport buffer ceiling', () => {
  it('receives responses larger than the default 10 MiB stdio limit', async () => {
    expect(MCP_STDIO_MAX_BUFFER_SIZE).toBe(64 * 1024 * 1024)

    const client = new Client({ name: 'buffer-test-client', version: '1.0.0' })
    const transport = createTransport({
      command: execPath,
      args: ['-e', largeServerScript],
    })
    try {
      await client.connect(transport)
      const result = await client.callTool({ name: 'large_response', arguments: {} })
      expect(result.content).toHaveLength(1)
      expect((result.content as Array<{ type: string, text: string }>)[0]?.text.length).toBe(LARGE_PAYLOAD_BYTES)
    }
    finally {
      await client.close()
    }
  })

  it('reproduces the default 10 MiB stdio ReadBuffer overflow without maxBufferSize', async () => {
    const client = new Client({ name: 'default-buffer-client', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: execPath,
      args: ['-e', largeServerScript],
      stderr: 'pipe',
    })
    const transportErrors: string[] = []
    transport.onerror = (error) => {
      transportErrors.push(error.message)
    }
    try {
      await client.connect(transport)
      await expect(client.callTool({ name: 'large_response', arguments: {} }, undefined, { timeout: 5000 })).rejects.toThrow()
      expect(transportErrors.some(message => /ReadBuffer|maximum size/i.test(message))).toBe(true)
    }
    finally {
      await client.close().catch(() => {})
    }
  })
})

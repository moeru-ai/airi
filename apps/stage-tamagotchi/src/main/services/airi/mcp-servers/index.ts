import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { ModelProposal } from '@proj-airi/computer-use-mcp'

import type {
  ElectronMcpApplyResult,
  ElectronMcpCallToolPayload,
  ElectronMcpCallToolResult,
  ElectronMcpConfigFile,
  ElectronMcpConfigText,
  ElectronMcpRuntimeStatus,
  ElectronMcpServerConfig,
  ElectronMcpServerRuntimeStatus,
  ElectronMcpTestPayload,
  ElectronMcpTestResult,
  ElectronMcpToolDescriptor,
} from '../../../../shared/eventa'
import type { InvocationAttribution } from '../computer-use/attribution'
import type { GroundingSnapshotLike } from '../computer-use/auto-policy'
import type { ChatTools } from '../dual-path/chat'
import type { TerminalApprovalOptions } from './terminal-approval'
import type { McpTransport } from './transport'

import nodeProcess, { env, execPath, platform } from 'node:process'

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { useLogg } from '@guiiai/logg'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { defineInvokeHandler } from '@moeru/eventa'
import { errorMessageFrom } from '@moeru/std'
import { waylandCaptureTimeoutMs } from '@proj-airi/stage-shared/computer-use'
import { bundledTerminalServerName, computerUseApprovalExecuteMethod, computerUseApprovalRejectMethod, computerUseControlEnabledEnv, computerUseControlNonceEnv, terminalControlEnabledEnv, terminalControlNonceEnv, terminalOriginMetaKey } from '@proj-airi/stage-shared/terminal-approval'
import { app, shell } from 'electron'

import {
  electronMcpApplyAndRestart,
  electronMcpCallTool,
  electronMcpGetRuntimeStatus,
  electronMcpListTools,
  electronMcpOpenConfigFile,
  electronMcpReadConfigText,
  electronMcpTestServer,
  electronMcpToolsChanged,
  electronMcpWriteConfigText,
} from '../../../../shared/eventa'
import { isHttpServerConfig, parseElectronMcpConfigText } from '../../../../shared/mcp-config'
import { onAppBeforeQuit } from '../../../libs/bootkit/lifecycle'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { validateAttribution } from '../computer-use/attribution'
import { decideComputerUseAuto, foregroundMatchesComputerCard, groundingMatchesComputerCard, isDeniedWindow, isTerminalWindow, sanitizeAllowedApps } from '../computer-use/auto-policy'
import { consultAuto } from '../computer-use/auto-review'
import { McpClient } from './client'
import { bindTerminalApproval } from './terminal-approval'
import { defaultBundledToolExposure } from './tool-exposure'
import { createTransport } from './transport'

export function resolveBundledWindowsNativeBin(): string | undefined {
  if ('COMPUTER_USE_NATIVE_BIN' in env) {
    const explicit = env.COMPUTER_USE_NATIVE_BIN?.trim()
    return explicit && existsSync(explicit) ? explicit : undefined
  }
  const resourcesPath = (nodeProcess as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const directCandidates = [
    ...(resourcesPath ? [join(resourcesPath, 'computer-use-native', 'computer-use-native.exe')] : []),
    join(app.getAppPath(), 'computer-use-native', 'computer-use-native.exe'),
  ]
  for (const candidate of directCandidates) {
    if (existsSync(candidate))
      return candidate
  }
  const relCandidates = [
    join('services', 'computer-use-native', 'target', 'release', 'computer-use-native.exe'),
    join('tools', 'computer-use-native', 'computer-use-native.exe'),
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of relCandidates) {
      const full = join(dir, rel)
      if (existsSync(full))
        return full
    }
  }
  return undefined
}

/**
 * Picks the Computer Use executor that the current host can actually construct.
 *
 * NOTICE:
 * The bundled Terminal carries Computer Use in the same process, and the server
 * refuses to start when the configured executor does not accept the host
 * platform. Hardcoding the Windows executor therefore removed Terminal on every
 * other platform. On Windows, `windows-native` is preferred whenever the Rust
 * daemon binary is present, with a clean fallback to `auv`. Unknown hosts fall
 * back to `dry-run`, which reports `performed: false` instead of pretending the
 * input reached the desktop.
 */
export function bundledComputerUseExecutor(nativeBinPath?: string) {
  switch (platform) {
    case 'win32': {
      const requested = env.COMPUTER_USE_EXECUTOR?.trim()
      if (requested === 'windows-native' || requested === 'dry-run' || requested === 'auv')
        return requested
      return nativeBinPath ? 'windows-native' : 'auv'
    }
    case 'darwin':
      return 'macos-local'
    case 'linux':
      return env.WAYLAND_DISPLAY?.trim() ? 'auv-wayland' : 'dry-run'
    default:
      return 'dry-run'
  }
}

function waylandSessionEnv(): Record<string, string> {
  const sessionEnv: Record<string, string> = {}
  // The SDK's stdio transport inherits shell variables, but not the display or portal session.
  for (const key of ['WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'PIPEWIRE_REMOTE']) {
    const value = env[key]
    if (value !== undefined)
      sessionEnv[key] = value
  }
  return sessionEnv
}

interface McpServerSession {
  client: Client
  transport: McpTransport
  lifetime: AbortController
  config: ElectronMcpServerConfig
  terminalNonce?: string
  computerUseNonce?: string
  bundledTerminal: boolean
}

function isBundledWaylandSession(session: McpServerSession) {
  return session.bundledTerminal
    && !isHttpServerConfig(session.config)
    && session.config.env?.COMPUTER_USE_EXECUTOR === 'auv-wayland'
}

interface ComputerUseApprovalOwner {
  session: McpServerSession
  requestId: string
  attribution: InvocationAttribution
  toolName: string
  actionKind: string
}

export interface McpManager {
  chat?: ChatTools
  validateChatRequest?: TerminalApprovalOptions['actions']['validateRequest']
  ensureConfigFile: () => Promise<{ path: string }>
  openConfigFile: () => Promise<{ path: string }>
  applyAndRestart: () => Promise<ElectronMcpApplyResult>
  onToolsChanged: (listener: (serverName: string) => void) => () => void
  /** Ensures the bundled Terminal/Computer Use MCP server is enabled and running, preserving existing config keys. */
  ensureBundledTerminalEnabled: () => Promise<{ enabled: boolean, started: boolean }>
  /** Returns the current catalog, or a descriptor from only the named server for an exact tool name. */
  listTools: (name?: string, options?: { externalDelegation?: boolean }) => Promise<ElectronMcpToolDescriptor[]>
  /** Dispatches the exact tool name once. A failed reply does not prove the absence of effects. */
  callTool: (payload: ElectronMcpCallToolPayload, senderWebContentsId?: number, signal?: AbortSignal, proposal?: ModelProposal) => Promise<ElectronMcpCallToolResult>
  stopAll: () => Promise<void>
  getRuntimeStatus: () => ElectronMcpRuntimeStatus
  readConfigText: () => Promise<ElectronMcpConfigText>
  writeConfigText: (text: string) => Promise<ElectronMcpConfigText>
  testServer: (payload: ElectronMcpTestPayload) => Promise<ElectronMcpTestResult>
  /** Reads the bundled Terminal runner directory. Missing service or an unreadable state returns undefined. */
  readBundledTerminalCwd: () => Promise<string | undefined>
  /** Reads the bundled Desktop foreground application for Computer Use Auto. */
  readBundledForeground: () => Promise<{ appName: string, windowTitle?: string, isSelf?: boolean } | undefined>
  /** Reads currently open non-denied, non-terminal desktop app names for the multi-app Auto whitelist UI. */
  readBundledOpenApps: () => Promise<string[]>
  /** Reads one grounding target and its snapshot identity for a desktop click target id. */
  readGroundingCandidate: (candidateId: string) => Promise<{ label: string, snapshotId: string } | undefined>
}

const toolNameSeparator = '::'
const mcpRequestTimeoutMsec = 10_000
const mcpRequestMaxTotalTimeoutMsec = 15_000
const waylandMcpRequestTimeoutMsec = waylandCaptureTimeoutMs + mcpRequestTimeoutMsec
const mcpTestStderrMaxChars = 16_000
function stringifyError(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

function combineSignals(...signals: Array<AbortSignal | undefined>) {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0)
    return undefined
  if (active.length === 1)
    return active[0]
  return AbortSignal.any(active)
}

function normalizeCallToolResult(result: { content?: unknown, structuredContent?: unknown, toolResult?: unknown, isError?: unknown }): ElectronMcpCallToolResult {
  const normalized: ElectronMcpCallToolResult = { dispatchOutcome: 'response_received' }
  if (Array.isArray(result.content))
    normalized.content = result.content as Array<Record<string, unknown>>
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent))
    normalized.structuredContent = result.structuredContent as Record<string, unknown>
  if (typeof result.isError === 'boolean')
    normalized.isError = result.isError
  if ('toolResult' in result)
    normalized.toolResult = result.toolResult
  return normalized
}

function parsePreparedGrounding(value: unknown): { snapshotId: string, candidateId: string, candidateLabel: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const record = value as Record<string, unknown>
  if (typeof record.snapshotId !== 'string' || !record.snapshotId.trim())
    return undefined
  if (typeof record.candidateId !== 'string' || !record.candidateId.trim())
    return undefined
  if (typeof record.candidateLabel !== 'string' || !record.candidateLabel.trim())
    return undefined
  return {
    snapshotId: record.snapshotId,
    candidateId: record.candidateId,
    candidateLabel: record.candidateLabel.trim(),
  }
}

function failedBeforeDispatchResult(error: unknown): ElectronMcpCallToolResult {
  return {
    dispatchOutcome: 'failed_before_dispatch',
    isError: true,
    content: [{ type: 'text', text: errorMessageFrom(error) ?? 'Unknown error.' }],
  }
}

function getConfigPath() {
  return join(app.getPath('userData'), 'mcp.json')
}

function parseQualifiedToolName(name: string) {
  const separatorIndex = name.indexOf(toolNameSeparator)
  if (separatorIndex <= 0 || separatorIndex === name.length - toolNameSeparator.length) {
    throw new Error(`invalid qualified tool name: ${name}`)
  }

  return {
    serverName: name.slice(0, separatorIndex),
    toolName: name.slice(separatorIndex + toolNameSeparator.length),
  }
}

async function closeSession(session: McpServerSession) {
  try {
    await session.client.close()
  }
  catch {
    await session.transport.close()
  }
}

/**
 * Builds the runtime status row for one server.
 *
 * Use when:
 * - Recording that a server started, stopped, or failed
 *
 * Expects:
 * - `config` already passed the MCP config schema
 * - `options.pid` is known for stdio servers only
 *
 * Returns:
 * - A status that reports a process for stdio servers and an endpoint for HTTP servers
 */
function describeRuntime(
  name: string,
  config: ElectronMcpServerConfig,
  state: ElectronMcpServerRuntimeStatus['state'],
  options: { pid?: number | null, lastError?: string } = {},
): ElectronMcpServerRuntimeStatus {
  const lastError = options.lastError === undefined ? {} : { lastError: options.lastError }

  if (isHttpServerConfig(config)) {
    return { name, state, transport: 'http', url: config.url, ...lastError }
  }

  return {
    name,
    state,
    transport: 'stdio',
    command: config.command,
    args: config.args ?? [],
    pid: options.pid ?? null,
    ...lastError,
  }
}

/**
 * Owns MCP sessions and runtime status in the main process.
 * `applyAndRestart` replaces the sessions from disk. `stopAll` closes them.
 * Discovery returns a complete catalog or rejects with all server failures.
 */
export function createMcpManager(terminalApproval?: TerminalApprovalOptions): McpManager {
  let manager: McpManager
  const log = useLogg('main/mcp').useGlobalConfig()
  const toolsChangedListeners = new Set<(serverName: string) => void>()
  const sessions = new Map<string, McpServerSession>()
  const computerUseApprovals = new Map<string, ComputerUseApprovalOwner>()
  // The desktop outlives a server connection. Reconnecting cannot confirm that a dispatched action stopped.
  let desktopLease: 'busy' | 'unknown' | undefined
  let toolExposureOverrides: Record<string, NonNullable<ElectronMcpToolDescriptor['exposure']>> = {}
  const runtimeStatuses = new Map<string, ElectronMcpServerRuntimeStatus>()
  let updatedAt = Date.now()

  const setRuntimeStatus = (status: ElectronMcpServerRuntimeStatus) => {
    runtimeStatuses.set(status.name, status)
    updatedAt = Date.now()
  }

  const ensureConfigFile = async () => {
    const path = getConfigPath()
    await mkdir(app.getPath('userData'), { recursive: true })

    try {
      await readFile(path, 'utf-8')
    }
    catch {
      const defaultMcpConfig: ElectronMcpConfigFile = {
        mcpServers: {},
      }
      await writeFile(path, `${JSON.stringify(defaultMcpConfig, null, 2)}\n`)
    }

    return { path }
  }

  const openConfigFile = async () => {
    const { path } = await ensureConfigFile()
    shell.showItemInFolder(path)
    return { path }
  }

  const readConfigFile = async (path: string): Promise<ElectronMcpConfigFile> => {
    const raw = await readFile(path, 'utf-8')
    return parseElectronMcpConfigText(raw)
  }

  const stopAll = async () => {
    const entries = [...sessions.entries()]
    for (const [name, session] of entries) {
      session.lifetime.abort(new Error('The MCP connection was replaced.'))
      for (const [actionId, owner] of computerUseApprovals) {
        if (owner.session === session)
          computerUseApprovals.delete(actionId)
      }
      await closeSession(session)
      setRuntimeStatus(describeRuntime(name, session.config, 'stopped'))
      sessions.delete(name)
    }
  }

  const startServer = async (name: string, config: ElectronMcpServerConfig, bundledTerminal: boolean) => {
    const terminalNonce = !isHttpServerConfig(config) && config.env?.[terminalControlEnabledEnv] === '1' && terminalApproval ? randomBytes(32).toString('hex') : undefined
    const computerUseNonce = !isHttpServerConfig(config) && config.env?.[computerUseControlEnabledEnv] === '1' && terminalApproval ? randomBytes(32).toString('hex') : undefined
    const controlledConfig = !isHttpServerConfig(config) && (terminalNonce || computerUseNonce)
      ? { ...config, env: { ...config.env, ...(terminalNonce ? { [terminalControlNonceEnv]: terminalNonce } : {}), ...(computerUseNonce ? { [computerUseControlNonceEnv]: computerUseNonce } : {}) } }
      : config
    const transport = createTransport(controlledConfig)
    const lifetime = new AbortController()
    const client = new McpClient({
      name: `proj-airi:stage-tamagotchi:mcp:${name}`,
      version: app.getVersion(),
    }, {
      listChanged: {
        tools: {
          autoRefresh: false,
          onChanged: () => {
            const isActiveSession = !lifetime.signal.aborted && sessions.get(name)?.client === client
            if (!isActiveSession)
              return
            for (const listener of toolsChangedListeners)
              listener(name)
          },
        },
      },
    })

    try {
      await client.connect(transport)
      if (transport instanceof StdioClientTransport) {
        transport.stderr?.on('data', (data) => {
          const text = data.toString('utf-8').trim()
          if (text) {
            log.withFields({ serverName: name }).warn(text)
          }
        })
      }
      const session: McpServerSession = { client, transport, lifetime, config, terminalNonce, computerUseNonce, bundledTerminal }
      sessions.set(name, session)
      client.onclose = () => {
        if (sessions.get(name) !== session)
          return
        lifetime.abort(new Error('The MCP connection closed.'))
        for (const [actionId, owner] of computerUseApprovals) {
          if (owner.session === session)
            computerUseApprovals.delete(actionId)
        }
        sessions.delete(name)
        setRuntimeStatus(describeRuntime(name, config, 'stopped'))
      }
      client.onerror = (error) => {
        if (sessions.get(name) === session)
          setRuntimeStatus(describeRuntime(name, config, 'error', { lastError: stringifyError(error) }))
      }
      setRuntimeStatus(describeRuntime(name, config, 'running', {
        pid: transport instanceof StdioClientTransport ? transport.pid : null,
      }))
    }
    catch (error) {
      await transport.close().catch(() => {})
      throw error
    }
  }

  const applyAndRestart = async (): Promise<ElectronMcpApplyResult> => {
    const { path } = await ensureConfigFile()
    const config = await readConfigFile(path)
    toolExposureOverrides = { ...config.toolExposure }
    const servers = { ...config.mcpServers }
    if (config.terminalEnabled) {
      if (bundledTerminalServerName in servers)
        throw new Error(`The server name "${bundledTerminalServerName}" is reserved for the bundled Terminal. Rename the external server or disable the bundled Terminal.`)
      const nativeBin = platform === 'win32' ? resolveBundledWindowsNativeBin() : undefined
      const executor = bundledComputerUseExecutor(nativeBin)
      servers[bundledTerminalServerName] = {
        command: execPath,
        args: [join(app.getAppPath(), 'out', 'bundle', 'main', 'terminal.mjs')],
        cwd: app.getPath('userData'),
        env: {
          ...(executor === 'auv-wayland' ? waylandSessionEnv() : undefined),
          ELECTRON_RUN_AS_NODE: '1',
          [terminalControlEnabledEnv]: '1',
          [computerUseControlEnabledEnv]: '1',
          COMPUTER_USE_APPROVAL_MODE: 'actions',
          COMPUTER_USE_EXECUTOR: executor,
          ...(nativeBin ? { COMPUTER_USE_NATIVE_BIN: nativeBin } : {}),
          ...(env.COMPUTER_USE_TEXT_ONLY_OBSERVE?.trim() ? { COMPUTER_USE_TEXT_ONLY_OBSERVE: env.COMPUTER_USE_TEXT_ONLY_OBSERVE.trim() } : {}),
          COMPUTER_USE_BROWSER_DOM_BRIDGE_ENABLED: 'false',
          COMPUTER_USE_DEFAULT_CAPTURE_AFTER: 'true',
          COMPUTER_USE_SESSION_ROOT: join(app.getPath('userData'), 'terminal-sessions'),
        },
      }
    }

    await stopAll()
    runtimeStatuses.clear()

    const result: ElectronMcpApplyResult = {
      path,
      started: [],
      failed: [],
      skipped: [],
    }

    for (const [name, server] of Object.entries(servers)) {
      if (server.enabled === false) {
        result.skipped.push({ name, reason: 'disabled' })
        setRuntimeStatus(describeRuntime(name, server, 'stopped'))
        continue
      }

      try {
        await startServer(name, server, config.terminalEnabled === true && name === bundledTerminalServerName)
        result.started.push({ name })
      }
      catch (error) {
        const message = stringifyError(error)
        result.failed.push({ name, error: message })
        setRuntimeStatus(describeRuntime(name, server, 'error', { lastError: message }))
      }
    }

    updatedAt = Date.now()

    return result
  }

  /**
   * The Host policy that applies when the user has not overridden the tool.
   * Reporting it separately lets the settings page tell a Host-owned `disabled`
   * (final) from a `disabled` the user chose (reversible).
   */
  const defaultExposureOf = (serverName: string, toolName: string): NonNullable<ElectronMcpToolDescriptor['exposure']> =>
    serverName === bundledTerminalServerName ? defaultBundledToolExposure(toolName) : 'router-only'

  const exposureOf = (serverName: string, session: McpServerSession, toolName: string): ElectronMcpToolDescriptor['exposure'] => {
    const qualifiedName = `${serverName}${toolNameSeparator}${toolName}`
    const defaultPolicy = defaultExposureOf(serverName, toolName)
    const configured = toolExposureOverrides[qualifiedName]
    const policy = defaultPolicy === 'disabled' ? 'disabled' : (serverName === bundledTerminalServerName ? (configured ?? defaultPolicy) : (configured === 'disabled' ? 'disabled' : 'router-only'))
    if (policy !== 'direct')
      return policy
    if (serverName !== bundledTerminalServerName)
      return 'direct'
    if ((toolName === 'terminal_exec' && session.terminalNonce) || session.computerUseNonce)
      return 'direct'
    return 'router-only'
  }

  const listTools = async (name?: string, options?: { externalDelegation?: boolean }): Promise<ElectronMcpToolDescriptor[]> => {
    const target = name === undefined ? undefined : parseQualifiedToolName(name)
    if (options?.externalDelegation && target?.serverName === bundledTerminalServerName)
      return []
    const entries = [...sessions.entries()]
      .filter(([serverName]) => !target || target.serverName === serverName)
      // Bundled Terminal/Computer Use is never exposed to external delegated advice paths.
      .filter(([serverName, session]) => !options?.externalDelegation || (!session.bundledTerminal && serverName !== bundledTerminalServerName))
      .sort(([left], [right]) => left.localeCompare(right))
    const listResult = await Promise.allSettled(entries.map(async ([serverName, session]) => {
      const response = await session.client.listTools(undefined, {
        timeout: mcpRequestTimeoutMsec,
        maxTotalTimeout: mcpRequestMaxTotalTimeoutMsec,
      })
      return response.tools.filter(item => !target || item.name === target.toolName).map<ElectronMcpToolDescriptor>(item => ({
        serverName,
        name: `${serverName}${toolNameSeparator}${item.name}`,
        toolName: item.name,
        description: session.bundledTerminal && item.name === 'terminal_exec'
          ? [
              item.description ?? 'Run a command in a local Shell.',
              isBundledWaylandSession(session)
                ? 'On Wayland, computer_observe can return a display screenshot. The bundled backend does not send desktop input.'
                : 'The bundled MCP includes AUV desktop observation and input. Use it for visual work. AIRI asks before each change unless Computer Use full mode is on for this conversation. Terminal permission is separate.',
              'Use confirmed facts to work toward the user’s goal.',
              'If evidence is incomplete, choose an observation that can resolve the gap.',
              'Verify the requested outcome before reporting completion.',
              'Prefer terminal_exec for local file and directory inspection. Use AUV for GUI tasks.',
            ].join(' ')
          : item.description,
        inputSchema: item.inputSchema,
        exposure: exposureOf(serverName, session, item.name),
        defaultExposure: defaultExposureOf(serverName, item.name),
      }))
    }))
    const tools: ElectronMcpToolDescriptor[] = []
    const failures: Error[] = []

    // Each result matches the sorted session snapshot. A partial catalog must
    // not report successful discovery while a server's tools remain unknown.
    for (const [index, result] of listResult.entries()) {
      const [serverName, session] = entries[index]
      if (result.status === 'fulfilled') {
        if (sessions.get(serverName) === session) {
          setRuntimeStatus(describeRuntime(serverName, session.config, 'running', {
            pid: session.transport instanceof StdioClientTransport ? session.transport.pid : null,
          }))
        }
        tools.push(...result.value)
        continue
      }

      if (sessions.get(serverName) === session)
        setRuntimeStatus(describeRuntime(serverName, session.config, 'error', { lastError: stringifyError(result.reason) }))
      log.withFields({ serverName }).withError(result.reason).warn('failed to list tools from mcp server')
      failures.push(new Error(`MCP server "${serverName}": ${errorMessageFrom(result.reason) ?? 'Unknown error.'}`, { cause: result.reason }))
    }

    if (failures.length > 0)
      throw new AggregateError(failures, failures.map(error => error.message).join('\n'))

    return tools
  }

  const callTool = async (payload: ElectronMcpCallToolPayload, senderWebContentsId?: number, signal?: AbortSignal, proposal?: ModelProposal): Promise<ElectronMcpCallToolResult> => {
    let qualifiedToolName: ReturnType<typeof parseQualifiedToolName>
    try {
      qualifiedToolName = parseQualifiedToolName(payload.name)
    }
    catch (error) {
      return failedBeforeDispatchResult(error)
    }

    const { serverName, toolName } = qualifiedToolName
    const session = sessions.get(serverName)
    if (!session)
      return failedBeforeDispatchResult(new Error(`mcp server is not running: ${serverName}`))
    if (exposureOf(serverName, session, toolName) === 'disabled')
      return failedBeforeDispatchResult(new Error(`MCP tool is disabled by the Host: ${payload.name}`))
    const terminalNonce = toolName === 'terminal_exec' ? session.terminalNonce : undefined
    const computerUseNonce = session.computerUseNonce
    const requestId = payload.requestId
    const hostControlled = terminalNonce || computerUseNonce
    if (proposal && (!session.bundledTerminal || !hostControlled))
      return failedBeforeDispatchResult(new Error('This decision requires the bundled Host-controlled server.'))
    const attribution = hostControlled && requestId ? validateAttribution(payload.attribution, senderWebContentsId) : undefined
    const requestSignal = hostControlled && requestId && attribution && terminalApproval
      ? terminalApproval.actions.requestSignal(requestId, attribution)
      : undefined
    const callSignal = combineSignals(signal, requestSignal, session.lifetime.signal)
    if (hostControlled) {
      if (!terminalApproval || !requestId || !attribution?.toolCallId)
        return failedBeforeDispatchResult(new Error('Host-controlled MCP actions require a normal Chat request registered by the Host.'))
      try {
        terminalApproval.actions.validateRequest(requestId, attribution)
      }
      catch (error) {
        return failedBeforeDispatchResult(error)
      }
    }

    const dispatch = async (onSettlement?: (result: ElectronMcpCallToolResult) => void): Promise<ElectronMcpCallToolResult> => {
      const capturesWaylandDisplay = isBundledWaylandSession(session)
        && (toolName === 'computer_observe' || (toolName === 'computer_verify' && payload.arguments?.check === 'screenshot_ready'))
      const result = await session.client.callTool({
        name: toolName,
        arguments: payload.arguments ?? {},
        ...(terminalNonce ? { _meta: { [terminalOriginMetaKey]: { nonce: terminalNonce, requestId, toolCallId: attribution?.toolCallId } } } : {}),
      }, undefined, {
        timeout: capturesWaylandDisplay ? waylandMcpRequestTimeoutMsec : mcpRequestTimeoutMsec,
        maxTotalTimeout: capturesWaylandDisplay ? waylandMcpRequestTimeoutMsec : mcpRequestMaxTotalTimeoutMsec,
        ...(callSignal ? { signal: callSignal } : {}),
      })

      const normalized = normalizeCallToolResult(result)
      if (session.bundledTerminal && toolName === 'computer_observe' && typeof result._meta?.observationDigest === 'string')
        normalized.decisionEvidence = { digest: result._meta.observationDigest }

      if (terminalNonce && attribution && terminalApproval && normalized.structuredContent?.status === 'approval_required') {
        return bindTerminalApproval({ options: terminalApproval, connection: { client: session.client, serverName, nonce: terminalNonce, pid: session.transport instanceof StdioClientTransport ? session.transport.pid : null, bundledTerminal: session.bundledTerminal, isCurrent: () => sessions.get(serverName) === session }, payload, attribution, result: normalized, onSettlement })
      }
      if (computerUseNonce && attribution && terminalApproval && normalized.structuredContent?.status === 'approval_required') {
        const pendingActionId = normalized.structuredContent.pendingActionId
        if (typeof pendingActionId !== 'string' || !pendingActionId)
          throw new Error('The Computer Use server did not return a pending action ID.')
        const declaredToolName = normalized.structuredContent.toolName
        if (declaredToolName !== toolName)
          throw new Error('The Computer Use approval does not match the requested tool.')
        const declaredAction = normalized.structuredContent.action
        const actionKind = declaredAction && typeof declaredAction === 'object' && !Array.isArray(declaredAction) && typeof (declaredAction as Record<string, unknown>).kind === 'string'
          ? (declaredAction as Record<string, unknown>).kind as string
          : undefined
        if (!actionKind)
          throw new Error('The Computer Use server did not return the prepared action kind.')
        const owner: ComputerUseApprovalOwner = { session, requestId: requestId!, attribution, toolName, actionKind }
        if (computerUseApprovals.has(pendingActionId))
          throw new Error('The Computer Use approval is already bound to another Chat request.')
        computerUseApprovals.set(pendingActionId, owner)
        const mode = terminalApproval.actions.modeForRequest('computer_use', requestId!, attribution.sessionId, senderWebContentsId)
        const fullSignal = mode === 'full' ? terminalApproval.actions.computerUseTurboSignal(attribution.sessionId, senderWebContentsId) : undefined
        const autoGrant = mode === 'auto' ? terminalApproval.actions.autoGrant('computer_use', attribution.sessionId, senderWebContentsId) : undefined
        const authorizationSignal = combineSignals(callSignal, fullSignal, autoGrant?.signal)
        let privateRequestSent = false
        // Rejection and execution share `privateRequestSent`, but only execution can
        // reach the desktop. Any failure after dispatch leaves the outcome open:
        // abort, timeout, and a lost reply all need `unknown` with `doNotReplay`.
        let dispatched = false
        const reject = async () => {
          if (privateRequestSent)
            return undefined
          privateRequestSent = true
          return await session.client.request({ method: computerUseApprovalRejectMethod, params: { nonce: computerUseNonce, pendingActionId, toolName, actionKind } }, CallToolResultSchema, {
            timeout: mcpRequestTimeoutMsec,
            maxTotalTimeout: mcpRequestMaxTotalTimeoutMsec,
          })
        }
        if (desktopLease) {
          computerUseApprovals.delete(pendingActionId)
          const reason = desktopLease === 'busy'
            ? 'Another desktop action is awaiting approval or execution.'
            : 'A previous desktop action has an unknown outcome. Check the desktop and restart AIRI before continuing.'
          await reject().catch(() => {})
          return failedBeforeDispatchResult(new Error(reason))
        }
        desktopLease = 'busy'
        let settled = false
        try {
          if (mode === 'auto') {
            const contextRecord = normalized.structuredContent.context
            const context = contextRecord && typeof contextRecord === 'object' && !Array.isArray(contextRecord) ? contextRecord as Record<string, unknown> : undefined
            const actionRecord = declaredAction && typeof declaredAction === 'object' && !Array.isArray(declaredAction) ? declaredAction as Record<string, unknown> : undefined
            const actionInput = actionRecord?.input && typeof actionRecord.input === 'object' && !Array.isArray(actionRecord.input)
              ? actionRecord.input as Record<string, unknown>
              : undefined
            const preparedGrounding = parsePreparedGrounding(normalized.structuredContent.preparedGrounding)
            let targetLabel: string | undefined
            let groundingSnapshotId: string | undefined
            if (actionKind === 'desktop_click_target') {
              const requestedCandidateId = typeof actionInput?.candidateId === 'string' ? actionInput.candidateId : ''
              if (!preparedGrounding || preparedGrounding.candidateId !== requestedCandidateId) {
                const rejected = await reject()
                if (!rejected)
                  throw new Error('The Computer Use approval was already dispatched.')
                const normalizedRejection = normalizeCallToolResult(rejected)
                return {
                  ...normalizedRejection,
                  isError: true,
                  content: [{ type: 'text', text: 'Computer Use Auto refused the desktop click because prepared grounding is missing.' }, ...(normalizedRejection.content ?? [])],
                  structuredContent: { ...normalizedRejection.structuredContent, status: 'rejected', approval: 'auto', reason: 'Desktop click approval is missing prepared grounding.' },
                }
              }
              targetLabel = preparedGrounding.candidateLabel
              groundingSnapshotId = preparedGrounding.snapshotId
            }
            const scrollPinnedToForeground = !isHttpServerConfig(session.config)
              && session.config.env?.COMPUTER_USE_EXECUTOR === 'windows-native'
            const foregroundIsSelf = typeof context?.appName === 'string' && isSelfApp(context.appName, context?.ownerPid)
            const decision = decideComputerUseAuto({
              frozenAppName: autoGrant?.frozenAppName ?? '',
              allowedApps: autoGrant?.allowedApps,
              scrollPinnedToForeground,
              foregroundIsSelf,
              actionKind,
              appName: typeof context?.appName === 'string' ? context.appName : undefined,
              windowTitle: typeof context?.windowTitle === 'string' ? context.windowTitle : undefined,
              contextAvailable: context?.available === true,
              targetLabel,
              groundingSnapshotId,
              action: actionRecord ? { kind: actionKind, input: actionInput } : undefined,
            })
            const verdict = await consultAuto({
              decision,
              signal: autoGrant?.signal ?? AbortSignal.abort(),
              sessionId: attribution.sessionId,
              turnId: attribution.turnId,
              cacheScope: `${attribution.turnId ?? ''}\0${pendingActionId}`,
              timeoutMs: terminalApproval.reviewTimeoutMs,
              cacheGet: key => terminalApproval.actions.cachedReview('computer_use', attribution.sessionId, senderWebContentsId, key),
              cacheSet: (key, value) => terminalApproval.actions.rememberReview('computer_use', attribution.sessionId, senderWebContentsId, key, value),
              review: terminalApproval.reviewAuto,
            })
            if (verdict.proceed && decision.outcome === 'review') {
              const foreground = await readBundledForeground()
              const groundingSnapshot = await readLastGroundingSnapshot()
              const foregroundOk = Boolean(foreground && foregroundMatchesComputerCard(decision.card, { available: true, appName: foreground.appName, windowTitle: foreground.windowTitle }))
              const groundingOk = groundingMatchesComputerCard(decision.card, groundingSnapshot)
              if (!foregroundOk || !groundingOk) {
                const rejected = await reject()
                if (!rejected)
                  throw new Error('The Computer Use approval was already dispatched.')
                const normalizedRejection = normalizeCallToolResult(rejected)
                const reason = !foregroundOk
                  ? 'The foreground window changed before dispatch.'
                  : 'The grounding snapshot changed before dispatch.'
                const userText = !foregroundOk
                  ? 'Computer Use Auto refused the action because the foreground window changed.'
                  : 'Computer Use Auto refused the action because the grounding snapshot changed.'
                return {
                  ...normalizedRejection,
                  isError: true,
                  content: [{ type: 'text', text: userText }, ...(normalizedRejection.content ?? [])],
                  structuredContent: { ...normalizedRejection.structuredContent, status: 'rejected', approval: 'auto', reason },
                }
              }
            }
            if (!verdict.proceed) {
              const rejected = await reject()
              if (!rejected)
                throw new Error('The Computer Use approval was already dispatched.')
              const normalizedRejection = normalizeCallToolResult(rejected)
              return {
                ...normalizedRejection,
                isError: true,
                content: [{ type: 'text', text: verdict.reason }, ...(normalizedRejection.content ?? [])],
                structuredContent: { ...normalizedRejection.structuredContent, status: 'rejected', approval: 'auto', reason: verdict.reason },
              }
            }
          }
          else if (mode !== 'full') {
            const transparency = normalized.structuredContent.transparency
            const summary = transparency && typeof transparency === 'object' && !Array.isArray(transparency)
              ? Object.values(transparency as Record<string, unknown>).filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join('\n')
              : `Computer Use requested a change through ${toolName}.`
            const approved = await terminalApproval.presentComputerUse({
              actionId: pendingActionId,
              requestId: requestId!,
              attribution,
              serverName,
              toolName,
              summary,
            }, authorizationSignal)
            if (!approved) {
              const rejected = await reject()
              if (!rejected)
                throw new Error('The Computer Use approval was already dispatched.')
              return normalizeCallToolResult(rejected)
            }
          }
          if (computerUseApprovals.get(pendingActionId) !== owner || sessions.get(serverName) !== session)
            throw new Error('The Computer Use approval connection or Chat request was replaced.')
          terminalApproval.actions.validateRequest(requestId!, attribution, { allowClosed: true })
          if (authorizationSignal?.aborted) {
            await reject()
            return {
              dispatchOutcome: 'failed_before_dispatch',
              isError: true,
              content: [{ type: 'text', text: 'Computer Use action was cancelled before dispatch.' }],
              structuredContent: { status: 'cancelled', pendingActionId },
            }
          }
          privateRequestSent = true
          dispatched = true
          const executed = await session.client.request({ method: computerUseApprovalExecuteMethod, params: { nonce: computerUseNonce, pendingActionId, toolName, actionKind } }, CallToolResultSchema, {
            ...(authorizationSignal ? { signal: authorizationSignal } : {}),
            timeout: mcpRequestMaxTotalTimeoutMsec,
            maxTotalTimeout: mcpRequestMaxTotalTimeoutMsec,
          })
          const reply = normalizeCallToolResult(executed)
          const result = reply.structuredContent
          if (result?.pendingActionId !== undefined && result.pendingActionId !== pendingActionId)
            throw new Error('The Computer Use reply belongs to another action.')
          const execution = result?.execution
          const outcomeUnresolved = execution !== null
            && typeof execution === 'object'
            && 'doNotReplay' in execution
            && execution.doNotReplay === true
          settled = typeof result?.status === 'string'
            && ['executed', 'rejected', 'denied', 'cancelled', 'failed', 'ok', 'error', 'unavailable'].includes(result.status)
            && !outcomeUnresolved
          return reply
        }
        catch (error) {
          if (!privateRequestSent && sessions.get(serverName) === session)
            await reject().catch(() => {})
          if (dispatched) {
            return {
              dispatchOutcome: 'outcome_unknown',
              isError: true,
              content: [{ type: 'text', text: 'The Computer Use action was dispatched before the failure. Its outcome is unknown. Check the current state before repeating it.' }],
              structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId },
            }
          }
          if (authorizationSignal?.aborted) {
            return {
              dispatchOutcome: 'failed_before_dispatch',
              isError: true,
              content: [{ type: 'text', text: 'Computer Use action was cancelled before dispatch.' }],
              structuredContent: { status: 'cancelled', pendingActionId },
            }
          }
          throw error
        }
        finally {
          desktopLease = dispatched && !settled ? 'unknown' : undefined
          if (computerUseApprovals.get(pendingActionId) === owner)
            computerUseApprovals.delete(pendingActionId)
        }
      }
      return normalized
    }

    // External servers cannot contribute trusted evidence, even under the same name.
    if (manager.chat && session.bundledTerminal && attribution && requestId)
      return manager.chat.forSession(attribution.sessionId).call(toolName, payload, dispatch, proposal)
    return dispatch()
  }

  const getRuntimeStatus = (): ElectronMcpRuntimeStatus => {
    return {
      path: getConfigPath(),
      servers: [...runtimeStatuses.values()].sort((left, right) => left.name.localeCompare(right.name)),
      updatedAt,
    }
  }

  const readConfigText = async (): Promise<ElectronMcpConfigText> => {
    const { path } = await ensureConfigFile()
    const text = await readFile(path, 'utf-8')
    return { path, text }
  }

  const writeConfigText = async (text: string): Promise<ElectronMcpConfigText> => {
    const { path } = await ensureConfigFile()
    const validated = parseElectronMcpConfigText(text)
    const normalized = `${JSON.stringify(validated, null, 2)}\n`
    await writeFile(path, normalized)
    return { path, text: normalized }
  }

  const testServer = async (payload: ElectronMcpTestPayload): Promise<ElectronMcpTestResult> => {
    const startedAt = Date.now()
    let transport: McpTransport | null = null
    let client: Client | null = null
    const stderrChunks: string[] = []

    const withDeadline = <V>(promise: Promise<V>, ms: number, label: string): Promise<V> => {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      })
      return Promise.race([promise, timeout]).finally(() => {
        if (timer)
          clearTimeout(timer)
      })
    }

    try {
      transport = createTransport(payload.config)
      client = new McpClient({
        name: `proj-airi:stage-tamagotchi:mcp:test:${payload.name}`,
        version: app.getVersion(),
      })

      if (transport instanceof StdioClientTransport) {
        transport.stderr?.on('data', (data) => {
          const text = data.toString('utf-8')
          if (text)
            stderrChunks.push(text)
        })
      }

      await withDeadline(client.connect(transport), mcpRequestMaxTotalTimeoutMsec, 'connect')

      const response = await client.listTools(undefined, {
        timeout: mcpRequestTimeoutMsec,
        maxTotalTimeout: mcpRequestMaxTotalTimeoutMsec,
      })

      if (stderrChunks.length > 0) {
        log.withFields({ serverName: payload.name }).debug(stderrChunks.join('').trim())
      }

      return {
        ok: true,
        tools: response.tools.map(tool => tool.name),
        durationMs: Date.now() - startedAt,
      }
    }
    catch (error) {
      const message = stringifyError(error)
      // Keep only the tail so a noisy failed server cannot flood the settings UI.
      const stderr = stderrChunks.join('').trim().slice(-mcpTestStderrMaxChars)
      return {
        ok: false,
        error: stderr ? `${message}\n\n${stderr}` : message,
        durationMs: Date.now() - startedAt,
      }
    }
    finally {
      if (client) {
        await client.close().catch(() => {})
      }
      if (transport) {
        await transport.close().catch(() => {})
      }
    }
  }

  async function readBundledTerminalCwd(): Promise<string | undefined> {
    const session = sessions.get(bundledTerminalServerName)
    if (!session)
      return undefined
    try {
      const result = await session.client.callTool({ name: 'terminal_get_state', arguments: {} }, undefined, {
        timeout: mcpRequestTimeoutMsec,
        maxTotalTimeout: mcpRequestTimeoutMsec,
      })
      const state = normalizeCallToolResult(result).structuredContent?.terminalState
      if (!state || typeof state !== 'object' || Array.isArray(state))
        return undefined
      const cwd = (state as { effectiveCwd?: unknown }).effectiveCwd
      return typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : undefined
    }
    catch {
      return undefined
    }
  }

  async function readDesktopRunState(): Promise<Record<string, unknown> | undefined> {
    const session = sessions.get(bundledTerminalServerName)
    if (!session)
      return undefined
    try {
      const result = await session.client.callTool({ name: 'desktop_get_state', arguments: {} }, undefined, {
        timeout: mcpRequestTimeoutMsec,
        maxTotalTimeout: mcpRequestTimeoutMsec,
      })
      const runState = normalizeCallToolResult(result).structuredContent?.runState
      return runState && typeof runState === 'object' && !Array.isArray(runState)
        ? runState as Record<string, unknown>
        : undefined
    }
    catch {
      return undefined
    }
  }

  function isSelfApp(appName: string, ownerPid?: unknown): boolean {
    if (typeof ownerPid === 'number' && ownerPid === nodeProcess.pid)
      return true
    return /^airi(?:\.exe)?$/i.test(appName.trim())
  }

  const SHELL_CHROME_APPS = new Set([
    'shellexperiencehost.exe',
    'startmenuexperiencehost.exe',
    'searchhost.exe',
    'textinputhost.exe',
    'systemsettings.exe',
    'dwm.exe',
  ])

  async function readBundledForeground(): Promise<{ appName: string, windowTitle?: string, isSelf?: boolean } | undefined> {
    const runState = await readDesktopRunState()
    const context = runState?.foregroundContext
    if (!context || typeof context !== 'object' || Array.isArray(context))
      return undefined
    const record = context as Record<string, unknown>
    if (record.available !== true || typeof record.appName !== 'string' || !record.appName.trim())
      return undefined
    const self = isSelfApp(record.appName, record.ownerPid)
    return {
      appName: record.appName,
      windowTitle: typeof record.windowTitle === 'string' ? record.windowTitle : undefined,
      ...(self ? { isSelf: true } : {}),
    }
  }

  async function readBundledOpenApps(): Promise<string[]> {
    const session = sessions.get(bundledTerminalServerName)
    if (!session)
      return []
    let rawWindows: unknown[] | undefined
    try {
      const result = await session.client.callTool({ name: 'desktop_observe_windows', arguments: { limit: 24 } }, undefined, {
        timeout: mcpRequestTimeoutMsec,
        maxTotalTimeout: mcpRequestTimeoutMsec,
      })
      const sc = normalizeCallToolResult(result).structuredContent
      const backend = sc?.backendResult as Record<string, unknown> | undefined
      const obs = backend?.observation as Record<string, unknown> | undefined
      if (Array.isArray(obs?.windows))
        rawWindows = obs.windows
    }
    catch {
      // Fall back to last grounding snapshot below.
    }
    if (!rawWindows) {
      const runState = await readDesktopRunState()
      const snapshot = runState?.lastGroundingSnapshot as Record<string, unknown> | undefined
      if (Array.isArray(snapshot?.windows))
        rawWindows = snapshot.windows
    }
    if (!rawWindows)
      return []
    const names: string[] = []
    for (const item of rawWindows) {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        continue
      const w = item as Record<string, unknown>
      if (w.isOnScreen === false)
        continue
      const appName = typeof w.appName === 'string' ? w.appName.trim() : ''
      const title = typeof w.title === 'string' ? w.title.trim() : ''
      if (!appName || isSelfApp(appName, w.ownerPid))
        continue
      const lower = appName.toLowerCase()
      if (SHELL_CHROME_APPS.has(lower))
        continue
      if (lower === 'applicationframehost.exe' && !title)
        continue
      if (lower === 'explorer.exe' && (!title || title === 'Program Manager'))
        continue
      if (isDeniedWindow(appName) || isDeniedWindow(title) || isTerminalWindow(appName) || isTerminalWindow(title))
        continue
      names.push(appName)
    }
    return sanitizeAllowedApps(undefined, names)
  }

  async function readLastGroundingSnapshot(): Promise<GroundingSnapshotLike | undefined> {
    const runState = await readDesktopRunState()
    const snapshot = runState?.lastGroundingSnapshot
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
      return undefined
    const snapshotRecord = snapshot as Record<string, unknown>
    if (typeof snapshotRecord.snapshotId !== 'string' || !snapshotRecord.snapshotId.trim())
      return undefined
    const candidates = snapshotRecord.targetCandidates
    if (!Array.isArray(candidates))
      return undefined
    const targetCandidates: GroundingSnapshotLike['targetCandidates'] = []
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
        continue
      const record = candidate as Record<string, unknown>
      if (typeof record.id !== 'string' || !record.id)
        continue
      targetCandidates.push({
        id: record.id,
        label: typeof record.label === 'string' ? record.label : undefined,
      })
    }
    return { snapshotId: snapshotRecord.snapshotId, targetCandidates }
  }

  async function readGroundingCandidate(candidateId: string): Promise<{ label: string, snapshotId: string } | undefined> {
    const runState = await readDesktopRunState()
    const snapshot = runState?.lastGroundingSnapshot
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
      return undefined
    const snapshotRecord = snapshot as Record<string, unknown>
    const candidates = snapshotRecord.targetCandidates
    const snapshotId = typeof snapshotRecord.snapshotId === 'string' ? snapshotRecord.snapshotId : ''
    if (!snapshotId.trim() || !Array.isArray(candidates))
      return undefined
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
        continue
      const record = candidate as Record<string, unknown>
      if (record.id === candidateId && typeof record.label === 'string' && record.label.trim().length > 0)
        return { label: record.label, snapshotId }
    }
    return undefined
  }

  const ensureBundledTerminalEnabled = async (): Promise<{ enabled: boolean, started: boolean }> => {
    const { path } = await ensureConfigFile()
    const config = await readConfigFile(path)
    if (config.terminalEnabled === true && sessions.has(bundledTerminalServerName))
      return { enabled: true, started: false }
    if (bundledTerminalServerName in config.mcpServers) {
      log.withFields({ serverName: bundledTerminalServerName }).warn('cannot auto-enable bundled Terminal because server name is reserved by user config')
      return { enabled: false, started: false }
    }
    if (config.terminalEnabled !== true) {
      const nextConfig = { ...config, terminalEnabled: true }
      await writeConfigText(JSON.stringify(nextConfig, null, 2))
    }
    await applyAndRestart()
    return { enabled: true, started: sessions.has(bundledTerminalServerName) }
  }

  manager = {
    validateChatRequest: terminalApproval?.actions.validateRequest.bind(terminalApproval.actions),
    ensureConfigFile,
    openConfigFile,
    applyAndRestart,
    onToolsChanged(listener) {
      toolsChangedListeners.add(listener)
      return () => toolsChangedListeners.delete(listener)
    },
    ensureBundledTerminalEnabled,
    listTools,
    callTool,
    stopAll,
    getRuntimeStatus,
    readConfigText,
    writeConfigText,
    testServer,
    readBundledTerminalCwd,
    readBundledForeground,
    readBundledOpenApps,
    readGroundingCandidate,
  }
  return manager
}

export async function setupMcpManager(terminalApproval?: TerminalApprovalOptions) {
  const log = useLogg('main/mcp').useGlobalConfig()
  const manager = createMcpManager(terminalApproval)

  onAppBeforeQuit(async () => {
    await manager.stopAll()
  })

  await manager.ensureConfigFile()

  try {
    await manager.applyAndRestart()
  }
  catch (error) {
    log.withError(error).warn('failed to apply mcp stdio config during startup')
  }

  return manager
}

export function createMcpServersService(params: { context: ReturnType<typeof createContext>['context'], manager: McpManager }) {
  const unsubscribe = params.manager.onToolsChanged((serverName) => {
    void params.context.emit(electronMcpToolsChanged, { serverName })
  })
  params.context.signal.addEventListener('abort', unsubscribe, { once: true })

  defineInvokeHandler(params.context, electronMcpOpenConfigFile, async () => {
    return params.manager.openConfigFile()
  })

  defineInvokeHandler(params.context, electronMcpApplyAndRestart, async () => {
    return params.manager.applyAndRestart()
  })

  defineInvokeHandler(params.context, electronMcpGetRuntimeStatus, async () => {
    return params.manager.getRuntimeStatus()
  })

  defineInvokeHandler(params.context, electronMcpListTools, async (payload) => {
    return params.manager.listTools(payload?.name)
  })

  defineInvokeHandler(params.context, electronMcpCallTool, async (payload, options) => {
    return params.manager.callTool(payload, requireMainFrameSender(options).id, options?.abortController?.signal)
  })

  defineInvokeHandler(params.context, electronMcpReadConfigText, async () => {
    return params.manager.readConfigText()
  })

  defineInvokeHandler(params.context, electronMcpWriteConfigText, async (payload) => {
    return params.manager.writeConfigText(payload.text)
  })

  defineInvokeHandler(params.context, electronMcpTestServer, async (payload) => {
    return params.manager.testServer(payload)
  })
}

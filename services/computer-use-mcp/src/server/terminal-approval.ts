import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import type { ExecuteAction } from './action-executor'
import type { ComputerUseServerRuntime } from './runtime'

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { terminalCommitSchema, terminalDiscardMethod, terminalDiscardSchema, terminalExecuteMethod, terminalStopMethod } from '@proj-airi/stage-shared/terminal-approval'
import { z } from 'zod'

import * as v from 'valibot'

/**
 * Receives private requests on the controlling stdio connection. Prepared records freeze execution, not human authority.
 * Main owns the decision. Public tools cannot reach these methods, and no request can consume a prepared record twice.
 */
export function registerTerminalApproval(server: McpServer, runtime: ComputerUseServerRuntime, executeAction: ExecuteAction) {
  /** The commands that run now, by the id of their prepared operation. */
  const running = new Map<string, { requestId: string, stop: AbortController }>()

  server.server.setRequestHandler(z.object({ method: z.literal(terminalExecuteMethod), params: z.unknown() }), async (request, extra) => {
    const params = v.parse(terminalCommitSchema, request.params)
    const { snapshot } = params
    const refused = (message: string, retired = false) => new McpError(ErrorCode.InvalidParams, message, {
      noNewDispatch: true,
      terminalLifecycle: retired ? 'closed' : 'unknown',
      preparedId: snapshot.preparedId,
      requestId: snapshot.requestId,
    })
    if (!runtime.terminalControlNonce || params.nonce !== runtime.terminalControlNonce)
      throw refused('This connection has no matching Host Terminal authority.')
    const pending = runtime.session.getPendingAction(snapshot.preparedId)
    if (!pending?.preparedTerminal || pending.action.kind !== 'terminal_exec')
      throw refused('The prepared Terminal operation is missing or was consumed.')
    if (JSON.stringify(pending.preparedTerminal) !== JSON.stringify(snapshot))
      throw refused('The prepared Terminal snapshot does not match.')
    if (extra.signal.aborted || Date.now() >= params.expiresAt) {
      runtime.session.removePendingAction(pending.id)
      runtime.stateManager.setPendingApprovalCount(runtime.session.listPendingActions().length)
      throw refused('Host authorization expired or its control request was cancelled before executor dispatch.', true)
    }
    const startPrepared = runtime.terminalRunner.startPrepared
    if (!startPrepared)
      throw refused('The Terminal executor has no prepared execution capability.')

    let executorInvoked = false
    let lifecycle: 'closed' | 'unknown' = 'unknown'
    let retired = false
    const result = await executeAction(pending.action, pending.toolName, {
      skipApprovalQueue: true,
      terminalExecution: (beginDispatch) => {
        if (extra.signal.aborted || runtime.session.getPendingAction(pending.id) !== pending || Date.now() >= params.expiresAt)
          throw refused('The prepared operation was cancelled, consumed or expired before executor dispatch.')
        beginDispatch()
        // Authorization and executor invocation share one synchronous turn.
        runtime.session.removePendingAction(pending.id)
        executorInvoked = true
        // A stop has a signal of its own. A cancelled request never answers, and the Host then loses the end of the command.
        const stop = new AbortController()
        const execution = startPrepared(snapshot, AbortSignal.any([extra.signal, stop.signal]))
        running.set(snapshot.preparedId, { requestId: snapshot.requestId, stop })
        void execution.lifecycle.then(() => running.delete(snapshot.preparedId))
        return {
          result: execution.result,
          lifecycle: execution.lifecycle.then((status) => {
            lifecycle = status
            return status
          }),
        }
      },
    })
    if (runtime.session.getPendingAction(pending.id) === pending) {
      runtime.session.removePendingAction(pending.id)
      retired = true
    }
    runtime.stateManager.setPendingApprovalCount(runtime.session.listPendingActions().length)
    return {
      ...result,
      structuredContent: {
        ...result.structuredContent,
        preparedId: snapshot.preparedId,
        requestId: snapshot.requestId,
        executorInvoked,
        noNewDispatch: !executorInvoked,
        terminalLifecycle: retired ? 'closed' : lifecycle,
      },
    }
  })

  server.server.setRequestHandler(z.object({ method: z.literal(terminalDiscardMethod), params: z.unknown() }), (request) => {
    const params = v.parse(terminalDiscardSchema, request.params)
    if (!runtime.terminalControlNonce || params.nonce !== runtime.terminalControlNonce)
      throw new McpError(ErrorCode.InvalidParams, 'This connection has no matching Host Terminal authority.')
    const pending = runtime.session.getPendingAction(params.preparedId)
    const discarded = pending?.preparedTerminal?.requestId === params.requestId
    if (discarded)
      runtime.session.removePendingAction(pending.id)
    runtime.stateManager.setPendingApprovalCount(runtime.session.listPendingActions().length)
    return Promise.resolve({ discarded })
  })

  server.server.setRequestHandler(z.object({ method: z.literal(terminalStopMethod), params: z.unknown() }), (request) => {
    const params = v.parse(terminalDiscardSchema, request.params)
    if (!runtime.terminalControlNonce || params.nonce !== runtime.terminalControlNonce)
      throw new McpError(ErrorCode.InvalidParams, 'This connection has no matching Host Terminal authority.')
    const execution = running.get(params.preparedId)
    // A command that ended, or that another request started, has nothing to stop here.
    const stopped = execution?.requestId === params.requestId
    if (stopped)
      execution?.stop.abort()
    return Promise.resolve({ stopped })
  })
}

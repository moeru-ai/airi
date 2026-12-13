import type { ElectronMcpCallToolResult, ElectronMcpRendererReceipt } from '../../../../shared/eventa'

// This symbol never crosses IPC. Only the manager has a live connection and the original pending owner.
// The manager's ordinary MCP result stays serializable without the private renderer annotation.
const provenance = Symbol('bundled-computer-act')
type LocalResult = ElectronMcpCallToolResult & { [provenance]?: ElectronMcpRendererReceipt }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Called only after the Host's private approval-execute promise, not discovery, ordinary calls or rejections. */
export function markBundledAction(
  result: ElectronMcpCallToolResult,
  owner: Omit<ElectronMcpRendererReceipt, 'executionId'>,
  connection: { bundled: boolean, direct: boolean, current: boolean, aborted: boolean, actionKind: string, decisionId: unknown },
) {
  if (!connection.bundled || !connection.direct || !connection.current || connection.aborted)
    return
  const data = result.structuredContent
  // The bundled executor returns one summary and an optional PNG. Neither a nested envelope nor an image is proof.
  const [summary, image] = result.content ?? []
  if (result.dispatchOutcome !== 'response_received' || result.isError || data?.status !== 'executed' || data.doNotReplay
    || !result.content || result.content.length > 2 || summary?.type !== 'text' || typeof summary.text !== 'string'
    || !summary.text.trim() || summary.text.trimStart().startsWith('{')
    || (result.content.length === 2 && (image?.type !== 'image' || image.mimeType !== 'image/png' || typeof image.data !== 'string' || !image.data.trim()))) {
    return
  }

  const model = record(data.modelDecision)
  const auth = record(data.authorization)
  const execution = record(data.execution)
  const verification = record(data.businessVerification)
  const backend = record(data.backendResult)
  if (model?.kind !== 'model_decision' || model.toolName !== 'computer_act'
    || typeof connection.decisionId !== 'string' || !connection.decisionId.trim() || model.decisionId !== connection.decisionId
    || data.action !== connection.actionKind || record(model.action)?.kind !== connection.actionKind || record(data.policy)?.requiresApproval !== true
    || auth?.kind !== 'authorization' || auth.source !== 'host' || auth.status !== 'granted'
    || execution?.kind !== 'execution' || execution.status !== 'delivered' || execution.dispatch !== 'accepted' || execution.doNotReplay !== false
    || typeof execution.executionId !== 'string' || !execution.executionId.trim()
    || verification?.kind !== 'business_verification' || verification.status !== 'not_run' || verification.executionId !== execution.executionId
    || !backend || backend.performed === false || backend.timedOut || backend.terminalLifecycle === 'unknown' || record(backend.postActionCapture)?.doNotReplay) {
    return
  }

  Object.defineProperty(result, provenance, { value: { ...owner, executionId: execution.executionId } })
}

export function forRenderer(result: LocalResult) {
  const forwarded: ElectronMcpCallToolResult & { rendererReceipt?: ElectronMcpRendererReceipt } = { ...result }
  const marker = result[provenance]
  if (marker)
    forwarded.rendererReceipt = marker
  else
    delete forwarded.rendererReceipt
  return forwarded
}

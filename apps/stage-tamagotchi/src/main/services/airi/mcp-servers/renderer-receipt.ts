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
  // The bundled executor returns one summary and an optional PNG. Neither a nested envelope nor an image is proof.
  const [summary, image] = result.content ?? []
  if (result.dispatchOutcome !== 'response_received' || result.isError || result.structuredContent?.status !== 'executed' || result.structuredContent.doNotReplay
    || !result.content || result.content.length > 2 || summary?.type !== 'text' || typeof summary.text !== 'string'
    || !summary.text.trim() || summary.text.trimStart().startsWith('{')
    || (result.content.length === 2 && (image?.type !== 'image' || image.mimeType !== 'image/png' || typeof image.data !== 'string' || !image.data.trim()))) {
    return
  }

  const model = record(result.structuredContent.modelDecision)
  const auth = record(result.structuredContent.authorization)
  const execution = record(result.structuredContent.execution)
  const verification = record(result.structuredContent.businessVerification)
  const backend = record(result.structuredContent.backendResult)
  if (model?.kind !== 'model_decision' || model.toolName !== 'computer_act'
    || typeof connection.decisionId !== 'string' || !connection.decisionId.trim() || model.decisionId !== connection.decisionId
    || result.structuredContent.action !== connection.actionKind || record(model.action)?.kind !== connection.actionKind || record(result.structuredContent.policy)?.requiresApproval !== true
    || auth?.kind !== 'authorization' || auth.source !== 'host' || auth.status !== 'granted'
    || execution?.kind !== 'execution' || execution.status !== 'delivered' || execution.dispatch !== 'accepted' || execution.doNotReplay !== false
    || typeof execution.executionId !== 'string' || !execution.executionId.trim()
    || verification?.kind !== 'business_verification' || verification.status !== 'not_run' || verification.executionId !== execution.executionId
    || !backend || backend.performed === false || backend.timedOut || backend.terminalLifecycle === 'unknown' || record(backend.postActionCapture)?.doNotReplay) {
    return
  }

  const receipt = { ...owner, executionId: execution.executionId }
  Object.defineProperty(result, provenance, { value: receipt })
  return receipt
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

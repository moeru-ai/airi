/** Allows Portal consent and startup of the AUV Runner and PipeWire stream. */
export const waylandCaptureTimeoutMs = 120_000

/** Each desktop observation, action or check needs a new call. A rerun replaces the original evidence. */
export function isComputerUseTool(name: string) {
  return name === 'computer_act' || name === 'computer_observe' || name === 'computer_verify'
}

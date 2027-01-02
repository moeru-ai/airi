import { loadCatchlightRuntime } from './catchlight-runtime'

export const CATCHLIGHT_MODEL_EXTENSION = '.clm'

/** Rejects when the file is not a Catchlight model. */
export async function assertCatchlightModel(file: Blob): Promise<void> {
  const runtime = await loadCatchlightRuntime()
  new runtime.Player(new Uint8Array(await file.arrayBuffer())).free()
}

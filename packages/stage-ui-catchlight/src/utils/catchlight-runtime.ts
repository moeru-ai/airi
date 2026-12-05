import type { PlayerModule } from '@catchlight/player'

import wasmUrl from '@catchlight/player/wasm/catchlight_bg.wasm?url'

let runtime: Promise<PlayerModule> | undefined

/** Every scene and preview of the page shares one runtime. A failed load is not kept. */
export function loadCatchlightRuntime(): Promise<PlayerModule> {
  // A dependency that Vite pre-bundles loses the binary next to the glue code, so the URL comes from an asset import.
  runtime ??= import('@catchlight/player/wasm')
    .then(async (wasm) => {
      await wasm.default({ module_or_path: wasmUrl })
      return wasm
    })
    .catch((error) => {
      runtime = undefined
      throw error
    })

  return runtime
}

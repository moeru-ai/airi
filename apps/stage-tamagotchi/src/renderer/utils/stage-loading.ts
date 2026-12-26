import type { StageModelRenderer } from '@proj-airi/stage-ui/stores/settings'

import type { StageComponentState } from './stage-three-transparency'

/**
 * Reports whether the main window still waits for the Stage to load.
 *
 * A Stage that fails never reaches `mounted`, and neither does a `disabled` Stage.
 * A `disabled` Stage has no model to load. It shows its own prompt to select one,
 * for example when a synchronized card names a model that this device cannot get.
 */
export function isStageLoading(params: {
  componentState: StageComponentState
  stageModelRenderer: StageModelRenderer
  hasRenderError: boolean
}) {
  return params.componentState !== 'mounted'
    && !params.hasRenderError
    && params.stageModelRenderer !== 'disabled'
}

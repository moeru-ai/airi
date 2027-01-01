import { CARD_STEP_TOOL_NAME } from '../../../../libs/bubble-cards/card-step'
import { CHANGE_GENERAL_MEMORY_TOOL_NAME, SHARE_MEMORY_TOOL_NAME } from '../../../../tools/memory'
import { PROPOSE_RECIPE_TOOL_NAME } from '../../../../tools/propose-recipe'

/** One tool call that asks the owner to allow a change, as the reply holds it. */
export interface ApprovalCall {
  toolCallId: string
  toolName: string
  /** The result of the call. A call that runs has none. */
  result?: unknown
}

/** How a reply shows the calls of one approval tool. */
export interface ApprovalTool {
  /**
   * The waiting text of the reply while the model writes a call of the tool. A tool whose arguments take long names
   * one, because the approval card shows only when the call is complete.
   */
  pendingKey?: string
}

/**
 * The tools that ask the owner through the approval card, by name. A new approval tool adds an entry here.
 *
 * A call of these tools shows as an approval card once its tool sends the request with `requestApproval`, also when
 * tool cards are off. A call whose result is no approval, such as a request that does not fit, shows as a row of its
 * tool call group.
 */
export const builtinApprovalTools: Readonly<Record<string, ApprovalTool>> = {
  [SHARE_MEMORY_TOOL_NAME]: {},
  [CHANGE_GENERAL_MEMORY_TOOL_NAME]: {},
  [CARD_STEP_TOOL_NAME]: {},
  // The code of a recipe can take half a minute.
  [PROPOSE_RECIPE_TOOL_NAME]: { pendingKey: 'stage.chat.reply-approval.writing-recipe' },
}

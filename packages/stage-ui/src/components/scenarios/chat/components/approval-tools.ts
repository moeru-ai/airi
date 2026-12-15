import { CHANGE_GENERAL_MEMORY_TOOL_NAME, SHARE_MEMORY_TOOL_NAME } from '../../../../tools/memory'
import { PROPOSE_RECIPE_TOOL_NAME } from '../../../../tools/propose-recipe'

/** One tool call that asks the owner to allow a change, as the reply holds it. */
export interface ApprovalCall {
  toolCallId: string
  toolName: string
  /** The result of the call. A call that runs has none. */
  result?: unknown
}

/**
 * The tools that ask the owner through the approval card. A new approval tool adds its name here.
 *
 * A call of these tools shows as an approval card once its tool sends the request with `requestApproval`, also when
 * tool cards are off. A call whose result is no approval, such as a request that does not fit, shows as a row of its
 * tool call group.
 */
export const builtinApprovalTools: readonly string[] = [SHARE_MEMORY_TOOL_NAME, CHANGE_GENERAL_MEMORY_TOOL_NAME, PROPOSE_RECIPE_TOOL_NAME]

/**
 * The waiting text of a reply while the model writes a call of an approval tool, for a tool whose arguments take long.
 * The code of a recipe can take half a minute, and the approval card shows only when the call is complete.
 */
export const approvalCallsPending: Readonly<Record<string, { pendingKey: string }>> = {
  [PROPOSE_RECIPE_TOOL_NAME]: { pendingKey: 'stage.chat.reply-approval.writing-recipe' },
}

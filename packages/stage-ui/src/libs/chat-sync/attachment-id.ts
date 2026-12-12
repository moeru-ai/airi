import { sha256Hex } from '../file-transfer/transfer'

/**
 * The cloud id of one image of a message. The same user, message, position, and image give the same id, so each
 * send path uploads the image one time.
 */
export async function cloudAttachmentIdOf(userId: string, messageId: string, index: number, ref: string) {
  return sha256Hex(new Blob([JSON.stringify([userId, messageId, index, ref])]))
}

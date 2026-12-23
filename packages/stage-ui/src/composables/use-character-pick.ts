import { storeToRefs } from 'pinia'

import { useWindowCharacterStore } from '../stores/character/window-character'
import { useCharacterLastChatsStore } from '../stores/chat/character-last-chats'
import { useChatSessionStore } from '../stores/chat/session-store'

/**
 * A pick on a rail of the characters that sits beside a list of the chats: beside the floating chat, in the classic
 * desktop chat window, and beside the chat panel of Stage Web and mobile drawers.
 *
 * Updates only this window's selected character and opens the last chat (or index/new chat) of that character, without
 * moving other windows or swapping the desktop stage character.
 */
export function useCharacterPick(options: { onPick?: () => void } = {}) {
  const windowCharacter = useWindowCharacterStore()
  const chatSession = useChatSessionStore()
  const { sessionMetas, index: sessionIndex } = storeToRefs(chatSession)
  const { lastChatOf, remember } = useCharacterLastChatsStore()

  /**
   * Whether a pick of a character opens a chat. A chat that the user deleted or archived since, the hidden chat of a
   * background task, and a chat that no longer has the character as a member, for example after a sync, do not open.
   */
  function opensOnPick(sessionId: string | undefined, characterId: string): sessionId is string {
    const meta = sessionId ? sessionMetas.value[sessionId] : undefined
    return !!meta && !meta.hidden && meta.archivedAt === undefined && chatSession.characterMembersOf(meta.sessionId).includes(characterId)
  }

  /** The number of the latest pick. A pick that a newer one overtakes selects no chat. */
  let latestPick = 0

  async function selectCharacter(characterId: string) {
    options.onPick?.()
    const pick = ++latestPick
    await remember(chatSession.activeSessionId)
    const chatId = [await lastChatOf(characterId), sessionIndex.value?.characters[characterId]?.activeSessionId]
      .find(sessionId => opensOnPick(sessionId, characterId))
      ?? await chatSession.ensureCharacterSession(characterId).catch(() => undefined)
    // A newer pick started while this one looked for its chat. The newer pick decides the chat and the character.
    if (pick !== latestPick)
      return
    windowCharacter.selectWindowCharacter(characterId)
    if (chatId)
      await chatSession.setActiveSession(chatId)
  }

  return { selectCharacter }
}

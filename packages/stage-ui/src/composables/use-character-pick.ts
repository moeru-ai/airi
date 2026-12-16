import { storeToRefs } from 'pinia'

import { useCharacterLastChatsStore } from '../stores/chat/character-last-chats'
import { useChatSessionStore } from '../stores/chat/session-store'
import { useCharacterActivation } from './use-character-activation'

/**
 * A pick on a rail of the characters that sits beside a list of the chats: beside the floating chat, and beside the
 * chat panel of Stage Web, in its panel and in the side drawer of the phone.
 *
 * It puts the character on the stage, with or without a chat, so the user can talk to it by voice at once. `onPick`
 * runs first, so the host can show the list of the conversations, where the user picks one.
 *
 * The chat that the user leaves becomes the last chat of its character. The pick opens the last chat of the picked
 * character, else the chat that the character opens, else a new chat. See `useCharacterLastChatsStore`. Every pick
 * opens a chat, because opening a chat activates its character, and of quick selections only the last one activates.
 * Before the chats are ready, the pick only activates the character.
 */
export function useCharacterPick(options: { onPick?: () => void } = {}) {
  const { activateCharacter } = useCharacterActivation()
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
    if (chatId)
      await chatSession.setActiveSession(chatId)
    else
      await activateCharacter(characterId)
  }

  return { selectCharacter }
}

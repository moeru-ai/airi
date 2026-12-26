# The character rail and the chat panel on the web stage

Status: proposed

## Context

`docs/ai/adr/2026-11-13-chat-selects-character.md` makes a character switcher activate a character and move each window to the chat of that character.

On a wide screen, the web header held the character switcher as a popover. The user had to open it to see the other characters.

## Decision

`CharacterRail` in `packages/stage-ui` lists the characters on the left of the stage, on a screen of 768 px or wider.

- The rail is the island of the floating chat, in its `island` variant. See [Beside the floating chat](#beside-the-floating-chat). It floats over the stage and does not change the position of the stage or of the chat panel.
- It shows avatars only, with the names in tooltips.
- The list puts characters with a recent visible conversation first. The other characters keep the card order.
- When a recent conversation changes the order, the avatars slide to their new places in 300 ms, in every form of the rail. With reduced motion, they move at once.
- A ring marks the character on the stage. Its accessible name and its tooltip say so in words.
- The rail shows no badge and no message preview.
- A pick on the rail goes to its host, and every host activates the character.
- On the wide stage, in the classic chat window, and beside the floating chat, a right click on an avatar opens a menu with Edit, which opens the page of that character. The menu opens beside the avatar, on the side of its tooltip, so it does not cover the avatar.
- The rail does not open the character management page. It asks its host, because each app opens settings in its own way.

The header has no character switcher. The rail replaces it, so the header keeps no control and no prop for it. `ProfileSwitcherPopover` stays in the package, because stage-tamagotchi-kirie uses it.

stage-web and Stage Pocket share the header and the wide stage page, so the wide page of Stage Pocket shows the rail too. The phone layout keeps its character drawer.

### The chat panel of the wide stage

The chat panel of stage-web and of the wide page of Stage Pocket has the two levels of the floating chat. It has the look of the web stage, not the islands of the floating chat.

- The panel reaches from the header to the action buttons at the bottom of the stage.
- The first level is the inline list of the conversations, the list of the phone drawer.
- The second level is the open conversation. Its head holds Back, the title of the conversation, and the mute button.
- The list pushes in from the start, and a conversation that the list opens pushes in from the end. Both take 340 ms with `cubic-bezier(0.32, 0.72, 0, 1)`, as in the floating chat.
- A swipe to the right with two fingers goes back to the list, with the rules of the floating chat. `useSwipeBack` in `packages/stage-ui` serves both.
- Escape in the conversation goes back to the list, unless the speech card or a recording used it. Escape that the list does not use goes back to the conversation.
- A pick on the rail shows the list and opens the last chat of the picked character. `useCharacterPick` in `packages/stage-ui` serves the floating chat, the wide stage, and the phone drawer.

### The phone drawer

- A pick on the rail of the drawer opens the last chat of the picked character. The drawer stays open on its list.
- The drawer is the list, and it comes in from the start. It pushes the conversation toward the end, as the list does in the chat panel of a wide screen, and the stage stays. The edge of the conversation follows the edge of the drawer in each frame, also under a finger.

### Beside the floating chat

The floating chat window of the desktop app has a column beside its panel, on the side away from the character.

- The column holds two islands of the same width, 56 px. Both are rounded rectangles with 20 px corners and the surface of a blurry `Dock`.
- The upper island holds the window buttons: Fold, Keep on top, and the grip of a free chat. The buttons are icons, so they fill the island as the buttons of a `Dock` do.
- The lower island is the rail in its `island` variant. It shows avatars only, with names in tooltips.
- An avatar is a solid picture, heavier than an icon. So the island leaves 12 px around each avatar and draws no fill behind it.
- A ring marks the character on the stage, and the other avatars are fainter, as on the other rails. A neutral ring marks the avatar under the pointer. Manage stands at the end of the island.
- A pick activates the character at once, with or without a chat. With voice input on, the user can talk to it at once. The panel then shows the conversations of that character.
- A pick opens the last chat of that character, from `useCharacterLastChatsStore`, through `useCharacterPick`. The chat that the pick leaves becomes the last chat of its character, so a switch to another character and back returns to it. The record lives in IndexedDB for each account, so it lasts across restarts. Each write drops the chats of deleted character cards.
- The index session of the character does not change. Voice input and wake words still use it, as after a chat that the user opens from the list.
- The panel has two levels: the list of the conversations and the open conversation. The list pushes in from the start. An opened conversation pushes in from the end.
- A swipe to the right with two fingers on the trackpad goes back from the conversation to the list. It starts only on a blank part of the conversation, where the conversation paints nothing of its own. The levels follow the fingers through the same states as the click. Past half the width, or with a quick swipe, the list opens. Else the conversation goes back. The message feed is transparent, so it has no swipe.
- The message feed has no panel and no column. Its dock opens the list. The panel and the column show until the user picks a conversation.

## Consequences

- The view slider on the left of the stage moves right by the width of the closed rail.
- The rail shows no last message line, because the conversation index does not store one.
- The minimum width of the floating chat stays 440 px, so its panel keeps 376 px beside the column.

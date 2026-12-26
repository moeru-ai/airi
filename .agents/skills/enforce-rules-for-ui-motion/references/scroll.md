# Scroll

Read these rules when a motion uses scroll, snap, or momentum, or when content follows the end of a list. They add to the rules of [SKILL.md](../SKILL.md).

## Keep native scroll

- Keep native scroll physics, snap, and momentum for paged content. Do not replace them with hand-written tweens.
- Accept that an indicator follows one frame later.
- Match scroll distance and momentum to the platform. Compare them with a reference browser.
- Derive input conversion factors from source code. Do not tune them by feel.
- Compute a scroll target from the final layout, after sticky elements dock.

## Follow the end of a list

- When the end of a list grows, the scroll container keeps the bottom distance in that frame.
- Stop following the bottom when the user scrolls away, hovers older content, or selects text.
- Count a scrollbar drag as user scroll intent, like wheel, touch, and keys.
- The scroll container owns the bottom follow. Content does not search for its scroll container.

## Checks

- Record scroll motion at real speed. A slowed animation does not slow scroll.
- Release a trackpad gesture halfway, flick, and jump over several pages. Each must continue from the hand without a stall.

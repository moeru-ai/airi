---
id: desktop-scroll-focus-and-step
title: Confirm focus and observe step-by-step before scrolling
lane: desktop
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [scroll, page down, scroll down, scroll up, list, page]
errorPatterns: [scroll_refused, scroll, out_of_bounds, focus]
commandPatterns: [scroll, pagedown, pageup]
---
- **Do**: confirm the target app is foreground-focused first, then after a single scroll step or page key press use `computer_observe` to confirm the content changed
- **Avoid**: blindly scrolling multiple times in a row without observing while focus is unconfirmed
- **Why**: system scrolling depends on focus and cursor position; blind scrolling easily overshoots the target area or scrolls another window.

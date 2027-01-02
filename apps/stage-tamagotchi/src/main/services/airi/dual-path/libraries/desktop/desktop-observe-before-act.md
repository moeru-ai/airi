---
id: desktop-observe-before-act
title: Observe the latest snapshot before clicking or typing
lane: desktop
priority: 90
preTurn: true
safeForUnknownOutcome: false
triggers: [click, button, input, type, desktop, window, browser]
errorPatterns: [missing_snapshot, invalid_target, target_not_found, grounding]
commandPatterns: [computer_act]
---
- **Do**: call `computer_observe` to get the latest window and control targets before clicking or typing, then call `computer_act` based on that snapshot
- **Avoid**: blindly guessing coordinates from experience or reusing a previous turn's snapshot ID to click directly
- **Why**: once the window position, focus, or control tree changes the old targets are immediately invalid; clicking directly misses the target or gets blocked by the gate.

---
id: desktop-foreground-toctou-reobserve
title: Re-observe when the foreground changes or the snapshot goes stale
lane: desktop
priority: 95
preTurn: false
safeForUnknownOutcome: false
triggers: [foreground, focus, window switch, stale snapshot, foreground]
errorPatterns: [foreground_changed_toctou, stale_snapshot, foreground_mismatch, grounding_mismatch, window changed]
commandPatterns: [computer_act]
---
- **Do**: immediately call `computer_observe` again to refresh the current foreground window and control list, focusing the target window first if necessary
- **Avoid**: resubmitting the just-rejected `computer_act` parameters unchanged
- **Why**: after a foreground switch or stale snapshot is detected the old grounding is invalidated; retrying without re-observing gets intercepted again.

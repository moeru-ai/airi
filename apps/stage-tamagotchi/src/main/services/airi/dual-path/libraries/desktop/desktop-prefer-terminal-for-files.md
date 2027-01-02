---
id: desktop-prefer-terminal-for-files
title: Prefer the terminal over the desktop for local file queries
lane: desktop
priority: 95
preTurn: true
safeForUnknownOutcome: false
triggers: [file, directory, drive, log, code, explorer]
errorPatterns: [window_not_found, no_foreground, desktop_unavailable]
commandPatterns: [computer_observe, computer_act]
---
- **Do**: prefer read-only `terminal_exec` commands when querying local files, directories, code, processes, or ports
- **Avoid**: opening Explorer screenshots or repeatedly operating desktop windows just to see directory contents
- **Why**: the terminal returns exact text in milliseconds, avoiding GUI occlusion, scroll-screen misses, and wasted action steps.

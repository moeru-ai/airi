---
id: win-list-drive-shallow
title: List the top level of drives or large directories first
lane: terminal
priority: 100
preTurn: true
safeForUnknownOutcome: false
triggers: [drive, root directory, directory, folder, Get-ChildItem, ls, dir, list files]
errorPatterns: [exit code 124, timed out, timeout, 15000ms]
commandPatterns: [-Recurse, Get-ChildItem, dir]
---
- **Do**: `Get-ChildItem -LiteralPath 'E:\' -Force` (list the top level first, then drill down on demand or add `-Depth 2`)
- **Avoid**: blindly adding `-Recurse` to an entire drive or a large directory
- **Why**: full-drive recursion sweeps through model weights, `.venv`, `node_modules` and other massive file sets, triggering the 15s timeout (exit 124) and flooding the context.

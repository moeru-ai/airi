---
id: win-unknown-write-verify-only
title: When a write outcome is unknown, verify read-only and never replay
lane: terminal
priority: 100
preTurn: false
safeForUnknownOutcome: true
triggers: [retry, timeout, disconnect, write failed, unknown state]
errorPatterns: [outcome_unknown, pending_write_locked, doNotReplay, response lost, unknown]
commandPatterns: [terminal_exec, Set-Content, Out-File, git commit, git push]
---
- **Do**: run read-only commands first (e.g. `Test-Path`, `Get-Item`, `git status`) to verify the target's actual current state
- **Avoid**: re-running the same mutation or commit command while the write outcome is unknown
- **Why**: a timeout or disconnect does not mean the command never ran; replaying it causes duplicate writes, conflicts, or triggers the write-lock interception.

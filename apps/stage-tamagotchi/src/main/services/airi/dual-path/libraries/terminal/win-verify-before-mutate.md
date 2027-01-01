---
id: win-verify-before-mutate
title: Verify the exact target before deleting or modifying
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [delete, clear, overwrite, move, rename, Remove-Item, Move-Item]
errorPatterns: [Access to the path, PermissionDenied, blocked, refused, broad delete, policy]
commandPatterns: [Remove-Item, "del ", "rm ", Move-Item, Clear-Content]
---
- **Do**: before modifying or deleting, verify the exact path and entry count with `Get-Item` / `Test-Path`, and operate on a single explicit target only
- **Avoid**: using wide wildcards with a direct `Remove-Item -Recurse -Force`, or deleting files without checking the current directory
- **Why**: broad deletion easily destroys irreversible data and is blocked outright by the safety approval policy.

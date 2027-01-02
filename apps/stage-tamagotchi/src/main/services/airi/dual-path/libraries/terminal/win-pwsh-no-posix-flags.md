---
id: win-pwsh-no-posix-flags
title: Do not pass POSIX flags to PowerShell
lane: terminal
priority: 90
preTurn: false
safeForUnknownOutcome: false
triggers: [ls, grep, head, tail, cat, rm, find, linux]
errorPatterns: [A parameter cannot be found, ParameterBindingException, not recognized as the name of a cmdlet, AmbiguousParameter]
commandPatterns: [ls -la, ls -al, head -n, tail -n, rm -rf, "grep ", cat -n, find .]
---
- **Do**: use native PowerShell commands: `Get-ChildItem`, `Select-String`, `Get-Content -TotalCount 50` / `-Tail 50`, `Remove-Item`
- **Avoid**: passing `-la`/`-rf` style Linux flags to `ls`/`cat`/`rm`, or calling `grep`/`head`/`tail` directly
- **Why**: in PowerShell `ls`/`cat`/`rm` are only aliases of native cmdlets and do not accept POSIX flags; wrong flags fail parameter binding immediately.

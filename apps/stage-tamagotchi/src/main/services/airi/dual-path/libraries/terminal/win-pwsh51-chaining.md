---
id: win-pwsh51-chaining
title: Chain commands in PowerShell 5.1
lane: terminal
priority: 95
preTurn: false
safeForUnknownOutcome: false
triggers: [powershell, run sequentially, multiple commands, &&, ||]
errorPatterns: [not a valid statement separator, token '&&', token '||', ParserError, Unexpected token]
commandPatterns: [&&, ||]
---
- **Do**: separate multiple commands with `;`, and check `$LASTEXITCODE` or `$?` when conditional branching is needed
- **Avoid**: using Bash-style `&&` or `||` in commands
- **Why**: the default Windows PowerShell 5.1 does not support `&&`/`||` chaining and raises a parser error immediately.

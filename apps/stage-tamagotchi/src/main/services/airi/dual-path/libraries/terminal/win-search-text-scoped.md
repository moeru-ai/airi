---
id: win-search-text-scoped
title: Scope text search to directories and extensions
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [search, find, search code, match, Select-String, rg, grep]
errorPatterns: [exit code 124, timed out, timeout, 15000ms, OutOfMemory]
commandPatterns: [Select-String, "rg ", findstr, -Recurse]
---
- **Do**: scope to a subdirectory and file extensions and cap the result count, e.g. `Select-String -Path '.\src\*.ts' -Pattern 'keyword' | Select-Object -First 30`
- **Avoid**: unfiltered full recursive search from the root or across the whole project tree
- **Why**: without excluding `node_modules`/`.git`/build artifacts the search times out, and massive output drowns the key matching lines.

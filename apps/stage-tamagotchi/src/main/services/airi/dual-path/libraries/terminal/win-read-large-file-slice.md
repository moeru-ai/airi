---
id: win-read-large-file-slice
title: Read large files and logs in slices
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [log, log, read file, view file content, Get-Content, large file]
errorPatterns: [exit code 124, timeout, truncated, OutOfMemory, too large]
commandPatterns: [Get-Content, "type ", "cat "]
---
- **Do**: read the head or tail in slices with `Get-Content -LiteralPath '...' -TotalCount 80` or `-Tail 80`, or pair with `Select-String` to locate line numbers
- **Avoid**: dumping a whole file of unknown size or a log file with an unbounded `Get-Content`
- **Why**: dumping a large file in full exhausts the time budget or gets truncated by the context, losing the error tail you actually need.

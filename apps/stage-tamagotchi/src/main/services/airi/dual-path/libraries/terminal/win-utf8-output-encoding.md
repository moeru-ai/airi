---
id: win-utf8-output-encoding
title: Specify UTF-8 encoding explicitly when reading or writing text
lane: terminal
priority: 75
preTurn: false
safeForUnknownOutcome: false
triggers: [mojibake, non-ascii, encoding, utf8, encoding]
errorPatterns: [encoding, UnicodeEncodeError, gbk, cp936, InvalidData]
commandPatterns: [Get-Content, Set-Content, Out-File, python]
---
- **Do**: add `-Encoding UTF8` explicitly when reading or writing text, and set `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()` first when needed
- **Avoid**: reading/writing or regex-matching non-ASCII content directly under the PowerShell 5.1 default code page
- **Why**: Windows PowerShell 5.1 defaults to ANSI/GBK; reading or writing UTF-8 non-ASCII text directly produces mojibake or failed matches.

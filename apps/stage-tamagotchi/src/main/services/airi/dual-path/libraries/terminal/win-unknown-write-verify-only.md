---
id: win-unknown-write-verify-only
title: 写入状态未知时只读核验勿重放
lane: terminal
priority: 100
preTurn: false
safeForUnknownOutcome: true
triggers: [重试, 超时, 断线, 写入失败, 未知状态]
errorPatterns: [outcome_unknown, pending_write_locked, doNotReplay, response lost, unknown]
commandPatterns: [terminal_exec, Set-Content, Out-File, git commit, git push]
---
- **建议**：先执行只读命令（如 `Test-Path`、`Get-Item`、`git status`）核验目标当前真实状态
- **不建议**：在写入结果未知时直接重跑同一条修改或提交命令
- **为什么**：超时或断线不代表命令未执行，直接重放会导致重复写入、冲突或触发写锁拦截。

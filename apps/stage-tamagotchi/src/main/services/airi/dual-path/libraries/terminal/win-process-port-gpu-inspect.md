---
id: win-process-port-gpu-inspect
title: Windows 查进程、端口与显存
lane: terminal
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [进程, 端口, 显存, 显卡, gpu, vram, port, process]
errorPatterns: [not recognized as the name of a cmdlet, A parameter cannot be found, lsof, netstat, "ps "]
commandPatterns: [ps aux, lsof, "ss -", top, nvidia-smi, netstat]
---
- **建议**：查进程用 `Get-Process`，查端口用 `Get-NetTCPConnection -LocalPort <端口>`，查显存用 `nvidia-smi --query-gpu=name,memory.used,memory.free --format=csv,noheader`
- **不建议**：使用 Linux 专用的 `ps aux`、`lsof`、`ss`、`top`
- **为什么**：Windows 无 `lsof`/`ss`，`ps` 是 `Get-Process` 别名，传 `aux` 会直接报错。

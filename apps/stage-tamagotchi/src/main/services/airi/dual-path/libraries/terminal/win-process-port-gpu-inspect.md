---
id: win-process-port-gpu-inspect
title: Inspect processes, ports and VRAM on Windows
lane: terminal
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [process, port, vram, gpu, graphics card, gpu, vram, port, process]
errorPatterns: [not recognized as the name of a cmdlet, A parameter cannot be found, lsof, netstat, "ps "]
commandPatterns: [ps aux, lsof, "ss -", top, nvidia-smi, netstat]
---
- **Do**: use `Get-Process` for processes, `Get-NetTCPConnection -LocalPort <port>` for ports, and `nvidia-smi --query-gpu=name,memory.used,memory.free --format=csv,noheader` for VRAM
- **Avoid**: using Linux-only `ps aux`, `lsof`, `ss`, `top`
- **Why**: Windows has no `lsof`/`ss`; `ps` is an alias of `Get-Process`, so passing `aux` fails immediately.

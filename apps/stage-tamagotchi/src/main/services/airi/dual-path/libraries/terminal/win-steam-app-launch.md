---
id: win-steam-app-launch
title: 启动 Steam 游戏先查注册表和 appmanifest 拿真实 AppID
lane: general
priority: 95
preTurn: true
safeForUnknownOutcome: false
triggers: [steam, 游戏, 通关, 启动游戏, 打开游戏, steam://, rungameid]
errorPatterns: [cannot find the file specified, where.exe, Start-Process : , steam]
commandPatterns: [Start-Process steam, where.exe steam, steam://]
---
- **建议**：先读 `(Get-ItemProperty 'HKCU:\Software\Valve\Steam').SteamPath` 和 `steamapps\appmanifest_*.acf` 里的 `"appid"` 与 `"name"`，再用 `Start-Process "steam://rungameid/<appid>"` 启动。
- **不建议**：靠记忆猜 Steam AppID，或假设 `steam` 在系统 `PATH` 里（`Start-Process steam` / `where.exe steam` 通常会失败）。
- **为什么**：Steam 不在默认 PATH，猜错 AppID 会启动错误游戏或毫无反应；读 `appmanifest_*.acf`（以及 `libraryfolders.vdf` 里的其他盘库）能一步拿到本机已装游戏的准确 ID。

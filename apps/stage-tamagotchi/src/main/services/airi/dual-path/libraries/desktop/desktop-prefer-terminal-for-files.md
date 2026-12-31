---
id: desktop-prefer-terminal-for-files
title: 查本地文件优先用终端而非桌面
lane: desktop
priority: 95
preTurn: true
safeForUnknownOutcome: false
triggers: [文件, 目录, 盘, 日志, 代码, 资源管理器]
errorPatterns: [window_not_found, no_foreground, desktop_unavailable]
commandPatterns: [computer_observe, computer_act]
---
- **建议**：查询本地文件、目录、代码、进程、端口时优先调用 `terminal_exec` 只读命令
- **不建议**：为了看目录内容去打开资源管理器截图或反复操作桌面窗口
- **为什么**：终端返回精确文本且毫秒级完成，避免 GUI 遮挡、滚屏遗漏和白耗操作步数。

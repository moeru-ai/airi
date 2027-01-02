---
id: win-steam-app-launch
title: Query the registry and appmanifest for the real AppID before launching a Steam game
lane: general
priority: 95
preTurn: true
safeForUnknownOutcome: false
triggers: [steam, game, beat the game, launch game, open game, steam://, rungameid]
errorPatterns: [cannot find the file specified, where.exe, Start-Process : , steam]
commandPatterns: [Start-Process steam, where.exe steam, steam://]
---
- **Do**: read `(Get-ItemProperty 'HKCU:\Software\Valve\Steam').SteamPath` and the `"appid"` and `"name"` fields in `steamapps\appmanifest_*.acf`, then launch with `Start-Process "steam://rungameid/<appid>"`.
- **Avoid**: guessing Steam AppIDs from memory, or assuming `steam` is on the system `PATH` (`Start-Process steam` / `where.exe steam` usually fails).
- **Why**: Steam is not on the default PATH; a wrong AppID launches the wrong game or does nothing. Reading `appmanifest_*.acf` (plus other drives listed in `libraryfolders.vdf`) gets the exact IDs of locally installed games in one step.

const { join } = require('node:path')
const process = require('node:process')

/**
 * Starts the packaged fixture without changing the user's AIRI profile.
 * Call stack: Electron -> isolated BrowserWindow -> distributed memory client.
 */
const { app, BrowserWindow } = require('electron')

if (!app.isPackaged)
  throw new Error('The memory smoke fixture must run as a packaged application.')
app.setPath('userData', process.env.AIRI_SMOKE_USER_DATA)
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  await window.loadFile(join(__dirname, 'index.html'))
}).catch(() => app.exit(1))
app.on('window-all-closed', () => app.quit())

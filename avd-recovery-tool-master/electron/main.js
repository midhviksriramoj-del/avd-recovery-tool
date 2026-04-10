const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('fs')
const path = require('path')

let logFilePath = ''

function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return '[unserializable]'
  }
}

function appendLog(level, message, meta) {
  if (!logFilePath) {
    return
  }

  const now = new Date().toISOString()
  const suffix = meta === undefined ? '' : ` ${safeStringify(meta)}`
  const line = `[${now}] [${level}] ${message}${suffix}\n`

  fs.appendFile(logFilePath, line, () => {})
}

function initializeLogging() {
  const logDir = path.join(app.getPath('home'), 'AVDRecoveryTool', 'logs')
  fs.mkdirSync(logDir, { recursive: true })

  logFilePath = path.join(logDir, 'app.log')
  appendLog('INFO', 'Logger initialized', { logFilePath })
}

function createWindow() {
  const win = new BrowserWindow({
    width:           960,
    height:          680,
    resizable:       false,
    maximizable:     false,
    fullscreenable:  false,
    title:           'AVD Desktop Recovery Tool',
    backgroundColor: '#070c18',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration:  false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    show: false,
  })

  win.loadFile(path.join(__dirname, '../dist/index.html'))
  win.once('ready-to-show', () => win.show())
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    appendLog('ERROR', 'Renderer failed to load', { errorCode, errorDescription })
  })

  // win.webContents.openDevTools()
}

ipcMain.handle('app-log', (_event, entry) => {
  const level = typeof entry?.level === 'string' ? entry.level.toUpperCase() : 'INFO'
  const message = typeof entry?.message === 'string' ? entry.message : 'No message'
  const meta = entry?.meta
  appendLog(level, message, meta)
  return true
})

ipcMain.handle('app-log-path', () => logFilePath)

app.whenReady().then(() => {
  initializeLogging()
  appendLog('INFO', 'App ready', {
    version: app.getVersion(),
    userData: app.getPath('userData'),
  })
  createWindow()
})

app.on('render-process-gone', (_event, webContents, details) => {
  appendLog('ERROR', 'Render process exited', {
    reason: details?.reason,
    exitCode: details?.exitCode,
    url: webContents?.getURL?.(),
  })
})

app.on('child-process-gone', (_event, details) => {
  appendLog('ERROR', 'Child process exited', details)
})

process.on('uncaughtException', (err) => {
  appendLog('ERROR', 'Uncaught exception in main', {
    message: err?.message,
    stack: err?.stack,
  })
})

process.on('unhandledRejection', (reason) => {
  appendLog('ERROR', 'Unhandled promise rejection in main', {
    reason: safeStringify(reason),
  })
})

app.on('window-all-closed', () => app.quit())

const { contextBridge, ipcRenderer } = require('electron')

function sendLog(level, message, meta) {
  ipcRenderer.invoke('app-log', { level, message, meta }).catch(() => {})
}

let parsedContext = {}

try {
  if (process.env.AVD_CONTEXT) {
    parsedContext = JSON.parse(process.env.AVD_CONTEXT)
  }
} catch (err) {
  sendLog('error', 'Failed to parse AVD_CONTEXT', {
    message: err?.message,
    stack: err?.stack,
  })
}

contextBridge.exposeInMainWorld('avdContext', {
  // Prefer JSON payload if available, fallback to env vars

  userUPN:        parsedContext.userUPN        || process.env.AVD_USER_UPN,
  machineName:    parsedContext.machineName    || process.env.AVD_MACHINE_NAME,
  healthState:    parsedContext.healthState    || process.env.AVD_HEALTH_STATE,
  drainMode:      parsedContext.drainMode      ?? (process.env.AVD_DRAIN_MODE === 'True'),
  assigned:       parsedContext.assigned       || process.env.AVD_ASSIGNED,
  subscriptionId: parsedContext.subscriptionId || process.env.AVD_SUBSCRIPTION,
  resourceGroup:  parsedContext.resourceGroup  || process.env.AVD_RESOURCE_GROUP,
  hostPoolName:   parsedContext.hostPoolName   || process.env.AVD_HOSTPOOL_NAME,
  location:       parsedContext.location       || process.env.AVD_LOCATION,
  os:             parsedContext.os             || process.env.AVD_OS,
  lastHeartbeat:  parsedContext.lastHeartbeat  || process.env.AVD_LAST_HEARTBEAT,

  logicAppStartUrl:  parsedContext.logicAppStartUrl  || process.env.LOGIC_APP_URL,
  logicAppStatusUrl: parsedContext.logicAppStatusUrl || process.env.LOGIC_APP_STATUS_URL,

  assignmentGroup: parsedContext.assignmentGroup || "AVD-Support"
})

contextBridge.exposeInMainWorld('appLogger', {
  info:  (message, meta) => sendLog('info', message, meta),
  warn:  (message, meta) => sendLog('warn', message, meta),
  error: (message, meta) => sendLog('error', message, meta),
  debug: (message, meta) => sendLog('debug', message, meta),
  getLogFilePath: () => ipcRenderer.invoke('app-log-path'),
})
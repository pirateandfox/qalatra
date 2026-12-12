const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  onOpenFile: (callback) => {
    const handler = (_event, filePath) => callback(filePath)
    ipcRenderer.on('open-file', handler)
    return () => ipcRenderer.removeListener('open-file', handler)
  },
  // The file that launched the app (opened from Finder), once; null if none.
  takeOpenedFile: () => ipcRenderer.invoke('md:take-opened-file'),
  // The Markdown editor's own file access for a file on this computer (electron-main.js md:*).
  mdExists: (p) => ipcRenderer.invoke('md:exists', p),
  mdRead: (p) => ipcRenderer.invoke('md:read', p),
  mdWrite: (p, content) => ipcRenderer.invoke('md:write', p, content),

  // Generic IPC invoke — used by api.ts to replace all fetch() calls
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),

  // Terminal IPC (replaces WebSocket)
  terminalStart: (cols, rows) => ipcRenderer.invoke('terminal:start', cols, rows),
  terminalInput: (data) => ipcRenderer.send('terminal:input', data),
  terminalResize: (cols, rows) => ipcRenderer.send('terminal:resize', cols, rows),
  onTerminalOutput: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('terminal:output', handler)
    return () => ipcRenderer.removeListener('terminal:output', handler)
  },
  onTerminalExit: (callback) => {
    const handler = (_event, code) => callback(code)
    ipcRenderer.on('terminal:exit', handler)
    return () => ipcRenderer.removeListener('terminal:exit', handler)
  },
  writeClipboard: (text) => ipcRenderer.send('clipboard:write', text),
  // The Desktop view's ⌘V reads the Mac clipboard to paste it on the box.
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  // Open a file path from a chat with this computer's default app (see shell:open-path).
  openPath: (p) => ipcRenderer.invoke('shell:open-path', p),
  // Save an attachment's bytes to a temp file and open it with the default app (shell:open-bytes).
  openBytes: (name, bytes) => ipcRenderer.invoke('shell:open-bytes', name, bytes),
  // Resolve a dragged-in File to its absolute path (File.path was removed in
  // modern Electron; webUtils is the sandbox-safe replacement). Used for
  // non-image files dropped onto the terminal on a same-machine backend.
  getPathForFile: (file) => { try { return webUtils.getPathForFile(file) } catch { return '' } },
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdaterStatus: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('updater:status', handler)
    return () => ipcRenderer.removeListener('updater:status', handler)
  },
})

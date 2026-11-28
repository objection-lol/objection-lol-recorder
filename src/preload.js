// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // Window management
  adjustWindowHeight: (hasError) => ipcRenderer.send('adjust-window-height', hasError),
  showErrorDialog: (title, message) => ipcRenderer.send('show-error-dialog', { title, message }),

  // Recording functions
  loadObjectionRecord: (args) => ipcRenderer.send('load-objection-record', args),
  showSaveDialog: () => ipcRenderer.invoke('show-save-dialog'),
  stopRecording: () => ipcRenderer.send('stop-recording'),
  showInFolder: (filePath) => ipcRenderer.send('show-in-folder', filePath),

  // Event listeners
  onRecordingStatus: (callback) => ipcRenderer.on('recording-status', (_, status) => callback(status)),
  onRecordingFinished: (callback) => ipcRenderer.on('recording-finished', (_, outputPath) => callback(outputPath)),
  onRecordingFailed: (callback) => ipcRenderer.on('recording-failed', (_, message) => callback(message)),
  onRecordingCancelled: (callback) => ipcRenderer.on('recording-cancelled', () => callback()),

  // Settings functions
  saveSettings: (settings) => ipcRenderer.send('save-settings', settings),
  loadSettings: () => ipcRenderer.invoke('load-settings'),
});

/**
 * Type definitions for Electron API
 */
type RecordingStatus = {
  phase: 'downloading' | 'starting' | 'loading' | 'recording' | 'mixing' | 'saving';
  /** 0–1, while downloading the renderer */
  progress?: number;
  /** Video recorded so far, while recording */
  videoMs?: number;
};

interface ElectronAPI {
  showSaveDialog: () => Promise<string | null>;
  loadObjectionRecord: (options: { id: number; fps: number; appendSeconds: number; outputPath: string }) => void;
  stopRecording: () => void;
  showInFolder: (filePath: string) => void;
  onRecordingStatus: (callback: (status: RecordingStatus) => void) => void;
  onRecordingFinished: (callback: (outputPath: string) => void) => void;
  onRecordingFailed: (callback: (message: string) => void) => void;
  onRecordingCancelled: (callback: () => void) => void;
  showErrorDialog: (title: string, message: string) => void;
  adjustWindowHeight: (hasAlert: boolean) => void;
  saveSettings: (settings: any) => void;
  loadSettings: () => Promise<any>;
}

interface Window {
  electronAPI?: ElectronAPI;
}

// Native Windows WebView2 IPC bridge matching desktop_window.rs

declare global {
  interface Window {
    ipc?: {
      postMessage: (message: string) => void
    }
  }
}

export function hasDesktopIpc(): boolean {
  return typeof window !== 'undefined' && typeof window.ipc?.postMessage === 'function'
}

export function postIpc(msg: string): void {
  try {
    window.ipc?.postMessage(msg)
  } catch {
    // Ignore when previewed in plain browser
  }
}

export const desktopWindow = {
  drag: () => postIpc('win:drag'),
  resizeN: () => postIpc('win:resize-n'),
  resizeNW: () => postIpc('win:resize-nw'),
  resizeNE: () => postIpc('win:resize-ne'),
  sysMenu: () => postIpc('win:sysmenu'),
  minimize: () => postIpc('win:minimize'),
  toggleMaximize: () => postIpc('win:toggle-max'),
  close: () => postIpc('win:close'),
  onlineLogin: () => postIpc('online:login'),
  onlineCancelLogin: () => postIpc('online:cancel-login'),
  perfMark: (stage: 'first-list' | 'first-thumbnail' | 'first-screen') => postIpc(`perf:${stage}`),
}

export function getAppVersion(): string {
  return document.documentElement.dataset.appVersion || '2.1.0'
}

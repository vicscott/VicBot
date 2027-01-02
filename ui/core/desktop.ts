export interface VicBotDesktopBridge {
  isDesktop: boolean;
  platform: string;
  arch: string;
  getCoreStatus(): Promise<{ state: string; url: string; loopbackUrl: string; version: string | null; pid: number | null; error: string | null }>;
  returnHome(): Promise<string>;
  openInBrowser(url?: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  openWorkspaceWindow(url: string): Promise<void>;
  restartCore(): Promise<void>;
  setTitleBarTheme(dark: boolean): void;
}

export function desktopBridge(): VicBotDesktopBridge | null {
  const bridge = (window as Window & { vicbotDesktop?: VicBotDesktopBridge }).vicbotDesktop;
  return bridge?.isDesktop ? bridge : null;
}

export const isDesktopApp = (): boolean => !!desktopBridge();

export function applyDesktopAttrs(): void {
  const bridge = desktopBridge();
  if (!bridge) return;
  document.documentElement.dataset.desktop = "electron";
  document.documentElement.dataset.platform = bridge.platform;
}

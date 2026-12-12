/// <reference types="vite/client" />

interface Window {
  FangcunAndroidDocuments?: {
    openDocument(requestId: string, url: string, fileName: string): void;
    supportsHtml?(): boolean;
  };
  FangcunAndroidDownloads?: {
    saveFile(requestId: string, url: string, fileName: string): void;
    openSaved(downloadId: string): void;
  };
  FangcunAndroidNotifications?: {
    notifyTaskEvent(event: "turn_completed" | "user_input_requested" | "task_failed", threadId: string, turnId: string): void;
    getMonitorStatus?(): string;
    requestNotificationPermission?(): void;
    openNotificationSettings?(): void;
    requestIgnoreBatteryOptimizations?(): void;
    openAppDetailsSettings?(): void;
    showLocalTestNotification?(): boolean;
    reconnectMonitor?(): void;
  };
  FangcunAndroidGateways?: {
    configureGateways(lanUrl: string | null, publicUrl: string | null): void;
  };
  FangcunAndroidUpdater?: {
    installUpdate(apkUrl: string, sha256: string): void;
  };
  FangcunAndroidAppearance?: {
    isSystemNight(): boolean;
    setSystemBars(darkIcons: boolean, background: string): void;
    setImmersiveFullscreen?(enabled: boolean, orientation?: "auto" | "landscape" | "portrait"): void;
  };
}

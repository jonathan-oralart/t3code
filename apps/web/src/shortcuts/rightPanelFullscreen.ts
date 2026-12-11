import type { SidebarController } from "../components/ui/sidebar";

const fullscreenSidebarRestore = new Map<string, boolean>();

export function clearRightPanelFullscreenSession(key: string): void {
  fullscreenSidebarRestore.delete(key);
}

export function resetRightPanelFullscreenSessionsForTest(): void {
  fullscreenSidebarRestore.clear();
}

export function toggleRightPanelFullscreenState(input: {
  readonly key: string;
  readonly isOpen: boolean;
  readonly isMaximized: boolean;
  readonly canOpen: boolean;
  readonly sidebar: SidebarController | null;
  readonly openAndMaximize: () => void;
  readonly setMaximized: (maximized: boolean) => void;
}): void {
  const { key, isOpen, isMaximized, canOpen, sidebar, openAndMaximize, setMaximized } = input;
  const canControlSidebar = sidebar !== null && !sidebar.isMobileViewport();
  const sidebarOpen = canControlSidebar ? sidebar.getOpen() : false;

  if (!isOpen) {
    if (!canOpen) return;
    fullscreenSidebarRestore.set(key, sidebarOpen);
    openAndMaximize();
    if (sidebarOpen) sidebar?.setOpen(false);
    return;
  }

  if (!isMaximized) {
    fullscreenSidebarRestore.set(key, sidebarOpen);
    setMaximized(true);
    if (sidebarOpen) sidebar?.setOpen(false);
    return;
  }

  // Already maximized without an active fullscreen session: hide the sidebar and remember it.
  if (!fullscreenSidebarRestore.has(key) && sidebarOpen) {
    fullscreenSidebarRestore.set(key, true);
    sidebar?.setOpen(false);
    return;
  }

  const restoreSidebar = fullscreenSidebarRestore.get(key) ?? false;
  fullscreenSidebarRestore.delete(key);
  setMaximized(false);
  if (restoreSidebar && canControlSidebar) {
    sidebar.setOpen(true);
  }
}

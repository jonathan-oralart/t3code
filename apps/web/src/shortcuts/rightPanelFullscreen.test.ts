import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  clearRightPanelFullscreenSession,
  resetRightPanelFullscreenSessionsForTest,
  toggleRightPanelFullscreenState,
} from "./rightPanelFullscreen";

function createHarness(initial: {
  isOpen?: boolean;
  isMaximized?: boolean;
  canOpen?: boolean;
  sidebarOpen?: boolean;
  isMobile?: boolean;
}) {
  let isOpen = initial.isOpen ?? true;
  let isMaximized = initial.isMaximized ?? false;
  let sidebarOpen = initial.sidebarOpen ?? true;
  const canOpen = initial.canOpen ?? true;
  const isMobile = initial.isMobile ?? false;

  const sidebar = {
    getOpen: () => sidebarOpen,
    setOpen: (open: boolean) => {
      sidebarOpen = open;
    },
    isMobileViewport: () => isMobile,
  };

  return {
    get state() {
      return { isOpen, isMaximized, sidebarOpen };
    },
    setSidebarOpen(open: boolean) {
      sidebarOpen = open;
    },
    toggle(key = "thread-1") {
      toggleRightPanelFullscreenState({
        key,
        isOpen,
        isMaximized,
        canOpen,
        sidebar,
        openAndMaximize: () => {
          isOpen = true;
          isMaximized = true;
        },
        setMaximized: (maximized) => {
          isMaximized = maximized;
        },
      });
    },
  };
}

describe("toggleRightPanelFullscreenState", () => {
  beforeEach(() => {
    resetRightPanelFullscreenSessionsForTest();
  });

  it("maximizes the panel and hides an open sidebar, then restores both on the second press", () => {
    const harness = createHarness({ isOpen: true, isMaximized: false, sidebarOpen: true });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: false });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: true });
  });

  it("keeps the sidebar hidden on restore if it was already hidden before entering fullscreen", () => {
    const harness = createHarness({ isOpen: true, isMaximized: false, sidebarOpen: false });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: false });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: false });
  });

  it("opens a closed panel straight into maximized and restores prior sidebar visibility", () => {
    const harness = createHarness({ isOpen: false, isMaximized: false, sidebarOpen: true });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: false });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: true });
  });

  it("completes fullscreen when already maximized with an open sidebar, then restores both", () => {
    const harness = createHarness({ isOpen: true, isMaximized: true, sidebarOpen: true });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: false });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: true });
  });

  it("does not restore a cleared session after a manual maximize toggle", () => {
    const harness = createHarness({ isOpen: true, isMaximized: false, sidebarOpen: true });

    harness.toggle("thread-1");
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: false });

    clearRightPanelFullscreenSession("thread-1");
    harness.toggle("thread-1");
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: false });
  });

  it("does not modify desktop sidebar state on mobile viewports", () => {
    const harness = createHarness({
      isOpen: true,
      isMaximized: false,
      sidebarOpen: true,
      isMobile: true,
    });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: true, sidebarOpen: true });

    harness.toggle();
    expect(harness.state).toEqual({ isOpen: true, isMaximized: false, sidebarOpen: true });
  });
});

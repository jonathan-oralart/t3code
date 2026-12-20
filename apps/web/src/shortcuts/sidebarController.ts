import * as React from "react";

export interface SidebarController {
  readonly getOpen: () => boolean;
  readonly setOpen: (open: boolean) => void;
  readonly isMobileViewport: () => boolean;
}

export const SidebarControllerContext = React.createContext<SidebarController | null>(null);

/** Non-subscribing sidebar controller for shortcuts; null outside a SidebarProvider. */
export function useOptionalSidebarController(): SidebarController | null {
  return React.use(SidebarControllerContext);
}

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import { getMessages, type M, msg } from "gt-react";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateDownloadedVersion,
  installDesktopUpdate,
} from "../desktopUpdate.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Installs without the confirmation dialog. */
export const ONE_CLICK_UPDATES: boolean = true;

type ToastId = ReturnType<typeof toastManager.add>;
// The download's progress toast, which the install that follows it takes over.
let downloadToastId: ToastId | null = null;

/**
 * downloadUpdate() can resolve just before the updater's update-downloaded event updates state;
 * wait for the downloaded status before triggering installUpdate().
 */
export async function waitForDesktopUpdateDownloaded(
  bridge: Pick<DesktopBridge, "getUpdateState" | "onUpdateState">,
  initialState: DesktopUpdateState,
): Promise<DesktopUpdateState> {
  if (initialState.status === "downloaded") return initialState;
  const isTerminal = (state: DesktopUpdateState) =>
    state.status === "downloaded" || state.status === "error" || state.status === "idle";
  return new Promise<DesktopUpdateState>((resolve) => {
    let settled = false;
    const finish = (state: DesktopUpdateState) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(state);
    };
    const unsubscribe = bridge.onUpdateState((state) => {
      if (isTerminal(state)) finish(state);
    });
    const timer = setTimeout(() => {
      void bridge.getUpdateState().then(finish, () => finish(initialState));
    }, 5_000);
    void bridge.getUpdateState().then((state) => {
      if (isTerminal(state)) finish(state);
    });
  });
}

/** `installDesktopUpdate` with a progress toast that stays up until the app restarts. */
export async function installDesktopUpdateWithProgress(
  bridge: DesktopBridge,
  expectedVersion: string,
): Promise<DesktopUpdateActionResult> {
  const reused = downloadToastId;
  downloadToastId = null;
  const m = await getMessages();
  const toast = {
    type: "loading" as const,
    title: m(msg("Installing update…")),
    description: m(msg("Restarting T3 Code…")),
  };
  if (reused !== null) toastManager.update(reused, toast);
  const toastId = reused ?? toastManager.add(toast);
  try {
    const result = await installDesktopUpdate(bridge, expectedVersion);
    if (!result.accepted || getDesktopUpdateActionError(result, expectedVersion, m)) {
      toastManager.close(toastId);
    }
    return result;
  } catch (error) {
    toastManager.close(toastId);
    throw error;
  }
}

function downloadingToast(m: M, percent: number | null) {
  return {
    type: "loading" as const,
    title:
      percent === null
        ? m(msg("Downloading update…"))
        : m(msg`Downloading update (${{ percent }}%)…`),
    description: m(msg("T3 Code will restart automatically when ready.")),
  };
}

/** Downloads the available update, then hands its version to `install`. */
export async function downloadAndInstallUpdate(
  bridge: DesktopBridge,
  install: (bridge: DesktopBridge, version: string) => Promise<boolean>,
): Promise<boolean> {
  const m = await getMessages();
  const toastId = toastManager.add(downloadingToast(m, null));
  let lastPercent: number | null = null;
  const unsubscribe = bridge.onUpdateState((state) => {
    if (state.status !== "downloading") return;
    const percent =
      typeof state.downloadPercent === "number" && Number.isFinite(state.downloadPercent)
        ? Math.floor(state.downloadPercent)
        : null;
    if (percent === lastPercent) return;
    lastPercent = percent;
    toastManager.update(toastId, downloadingToast(m, percent));
  });
  const fail = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  let version: string | null = null;
  try {
    const result = await bridge.downloadUpdate();
    unsubscribe();
    const actionError = getDesktopUpdateActionError(result);
    if (actionError) {
      fail(m(msg("Could not download update")), actionError);
    } else if (result.completed) {
      const ready = await waitForDesktopUpdateDownloaded(bridge, result.state);
      if (ready.status === "downloaded") version = getDesktopUpdateDownloadedVersion(ready);
    }
  } catch (error) {
    unsubscribe();
    fail(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
  }
  if (version === null) {
    toastManager.close(toastId);
    return false;
  }
  downloadToastId = toastId;
  return install(bridge, version);
}

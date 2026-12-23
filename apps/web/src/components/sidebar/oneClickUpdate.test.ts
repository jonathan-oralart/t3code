import { expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import { waitForDesktopUpdateDownloaded } from "./oneClickUpdate";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

it("waits for the downloaded state when downloadUpdate resolves before update-downloaded", async () => {
  const downloading: DesktopUpdateState = {
    ...baseState,
    status: "downloading",
    availableVersion: "1.2.0",
    downloadPercent: 100,
  };
  const downloaded: DesktopUpdateState = {
    ...baseState,
    status: "downloaded",
    availableVersion: "1.2.0",
    downloadedVersion: "1.2.0",
  };
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  const pending = waitForDesktopUpdateDownloaded(
    {
      getUpdateState: async () => downloading,
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    downloading,
  );
  for (const listener of listeners) listener(downloaded);
  expect(await pending).toEqual(downloaded);
  expect(listeners.size).toBe(0);
});

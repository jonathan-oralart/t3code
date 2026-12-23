import { startReadAloudBackgroundPrewarm } from "@t3tools/client-runtime/read-aloud";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { getClientSettings } from "../hooks/useSettings";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { readAloudController, readAloudLatestReply } from "./readAloud";

/** Prewarms each thread's reply as it finishes, opened or not. */
export function startReadAloudPrewarming(registry: AtomRegistry.AtomRegistry) {
  return startReadAloudBackgroundPrewarm({
    registry,
    environmentIdsAtom: environmentSummaries.environmentIdsAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    settings: () => getClientSettings().readAloud,
    latestReply: readAloudLatestReply,
    prewarm: (text, settings) => readAloudController.prewarm(text, settings),
  });
}

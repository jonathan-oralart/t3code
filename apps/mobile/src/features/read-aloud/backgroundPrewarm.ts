import { startReadAloudBackgroundPrewarm } from "@t3tools/client-runtime/read-aloud";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentShell } from "../../state/shell";
import { readAloudController, readAloudLatestReply } from "./playback";

const enabledEnvironmentIdsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("read-aloud-prewarm:environment-ids"));

/** Prewarms each thread's reply as it finishes, opened or not, while the app runs. */
export function installReadAloudPrewarming() {
  return startReadAloudBackgroundPrewarm({
    registry: appAtomRegistry,
    environmentIdsAtom: enabledEnvironmentIdsAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    settings: () => {
      const preferences = appAtomRegistry.get(mobilePreferencesAtom);
      return AsyncResult.isSuccess(preferences)
        ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
        : DEFAULT_READ_ALOUD_SETTINGS;
    },
    latestReply: readAloudLatestReply,
    prewarm: (text, settings) => readAloudController.prewarm(text, settings),
  });
}

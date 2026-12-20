import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { getMessages, msg, useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { getClientSettings, useClientSettings } from "../../hooks/useSettings";
import { readThreadVisibleTurnItems } from "../../state/entities";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { latestReadableAssistantReplyFromItems } from "@t3tools/shared/read-aloud-replies";
import { readAloudController, warmReadAloud } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";

/** Shows `title` and the error when reading message `id` failed. */
export function toastReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error")
    toastManager.add({ type: "error", title, description: result.error });
}

/** Finds the latest assistant reply with spoken text in a thread's timeline. */
export function latestReadableAssistantReply(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): { readonly messageId: string; readonly text: string } | null {
  return latestReadableAssistantReplyFromItems(visibleTurnItems.map((entry) => entry.item));
}

/** Toggles read aloud for the latest assistant reply with text in the open thread. */
export function toggleLatestThreadReadAloud(
  threadRef: ScopedThreadRef | null,
  routeThreadKey: string,
): boolean {
  const settings = getClientSettings().readAloud;
  const current = readAloudController.getSnapshot();
  const readingThisThread =
    current.id?.startsWith(`${routeThreadKey}:`) === true &&
    (current.status === "loading" || current.status === "playing" || current.status === "paused");
  if (settings.provider === "off") {
    if (readingThisThread) {
      readAloudController.stop();
      return true;
    }
    return false;
  }
  const latest =
    threadRef === null ? null : latestReadableAssistantReply(readThreadVisibleTurnItems(threadRef));
  if (!latest) {
    if (readingThisThread) {
      readAloudController.stop();
      return true;
    }
    return false;
  }
  const id = `${routeThreadKey}:${latest.messageId}`;
  void readAloudController.toggle(id, latest.text, settings).then(async () => {
    toastReadAloudError(id, (await getMessages())(msg("Could not read aloud")));
  });
  return true;
}

export function ReadAloudRow({ id, text }: { id: string; text: string }) {
  const provider = useClientSettings((value) => value.readAloud.provider);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  if (provider === "off") return null;
  const reading = readAloudButtonAction(state, id) !== "read";
  return (
    <div
      className={
        reading
          ? "mt-1.5 flex items-center gap-2 opacity-100 transition-opacity duration-200"
          : "mt-1.5 flex items-center gap-2 opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100 transition-opacity duration-200"
      }
    >
      <ReadAloudButton id={id} text={text} />
    </div>
  );
}

export function ReadAloudButton({ id, text }: { id: string; text: string }) {
  const settings = useClientSettings((value) => value.readAloud);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const prewarmStatus = useSyncExternalStore(readAloudController.subscribePrewarm, () =>
    readAloudController.getPrewarmStatus(text, settings),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  const gt = useGT();
  if (settings.provider === "off") return null;
  const action = readAloudButtonAction(state, id);
  const reading = action !== "read";
  const label =
    action === "stop" || action === "cancel"
      ? gt`Stop reading`
      : action === "resume"
        ? gt`Resume reading`
        : gt`Read aloud`;
  const prewarmSuffix =
    !reading && prewarmStatus === "warming"
      ? ` · ${gt`Warming…`}`
      : !reading && prewarmStatus === "ready"
        ? ` · ${gt`Ready (cached)`}`
        : "";
  const iconClassName = reading
    ? "size-3"
    : prewarmStatus === "warming"
      ? "size-3 text-warning animate-pulse"
      : prewarmStatus === "ready"
        ? "size-3 text-success"
        : "size-3";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            // The player above the composer shows what is being read; this only marks which reply.
            variant={reading ? "ghost" : "ghost-muted"}
            aria-label={label}
            aria-pressed={reading}
            onClick={async () => {
              await readAloudController.toggle(id, text, settings);
              toastReadAloudError(id, gt`Could not read aloud`);
            }}
          >
            <Volume2Icon className={iconClassName} />
          </Button>
        }
      />
      <TooltipPopup>
        {action === "cancel"
          ? gt`Cancel speech generation`
          : state.id === id && state.error
            ? state.error
            : `${label}${prewarmSuffix}`}
      </TooltipPopup>
    </Tooltip>
  );
}

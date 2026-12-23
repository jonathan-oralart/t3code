import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react-native";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { Pressable } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { readAloudButtonAction, type ReadAloudHighlight } from "@t3tools/client-runtime/read-aloud";
import { readAloudController, warmReadAloud } from "./playback";
import { useReadAloudSettings } from "./useReadAloudSettings";

/**
 * The block and word being read in message `id` (the button's id), as markdown ranges of the
 * text that message renders plus text cues, or null while another message or none is read.
 */
export function useReadAloudHighlight(id: string): ReadAloudHighlight | null {
  return useSyncExternalStore(readAloudController.subscribeHighlight, () => {
    const highlight = readAloudController.getHighlight();
    return highlight?.id === id ? highlight : null;
  });
}

/** Shows `title` and the error when reading message `id` failed. */
export function alertReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error") Dialog.alert(title, result.error);
}

type ReadAloudButtonProps = {
  id: string;
  text: string;
  buttonSize: number;
  iconSize: number;
  /** Prepares this reply's first sentence of speech ahead of a press, for the latest reply. */
  prewarm?: boolean;
  /** The reply's host's `windowsDrivePaths` capability. */
  windowsDrivePaths: boolean | undefined;
};

export function ReadAloudButton(props: ReadAloudButtonProps) {
  const settings = useReadAloudSettings();
  if (settings.provider === "off") return null;
  return <EnabledReadAloudButton {...props} settings={settings} />;
}

function EnabledReadAloudButton({
  id,
  text,
  buttonSize,
  iconSize,
  prewarm = false,
  windowsDrivePaths,
  settings,
}: ReadAloudButtonProps & { settings: ReadAloudSettings }) {
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  const prewarmStatus = useSyncExternalStore(readAloudController.subscribePrewarm, () =>
    readAloudController.getPrewarmStatus(text, settings),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Has the environment start the latest reply's first sentence of speech, so pressing Play starts at once.
  useEffect(() => {
    if (prewarm) void readAloudController.prewarm(text, settings);
  }, [prewarm, text, settings]);
  const gt = useGT();
  const reading = action !== "read";
  const label =
    action === "cancel"
      ? gt`Cancel speech generation`
      : action === "stop"
        ? gt`Stop reading`
        : action === "resume"
          ? gt`Resume reading`
          : gt`Read aloud`;
  const prewarmTint =
    !reading && prewarmStatus === "warming"
      ? "#f59e0b"
      : !reading && prewarmStatus === "ready"
        ? "#22c55e"
        : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: reading }}
      className="items-center justify-center"
      style={{
        width: buttonSize,
        height: buttonSize,
        opacity: !reading && prewarmStatus === "warming" ? 0.8 : 1,
      }}
      onPress={async () => {
        await readAloudController.toggle(id, text, settings, { windowsDrivePaths });
        alertReadAloudError(id, gt`Could not read aloud`);
      }}
    >
      {/* The same speaker as web; the player above the composer shows what is being read. */}
      <SymbolView
        name="speaker.wave.2"
        size={iconSize}
        tintColor={prewarmTint}
        tintColorClassName={
          prewarmTint ? undefined : reading ? "accent-foreground" : "accent-foreground-secondary"
        }
      />
    </Pressable>
  );
}

import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { spokenFileText } from "@t3tools/client-runtime/file-read-aloud";
import { useClientSettings } from "~/hooks/useSettings";
import { readAloudController } from "~/speech/readAloud";
import { toastReadAloudError } from "../chat/ReadAloudButton";
import { FileSurfaceAction } from "./fileSurfaceChrome";

export {
  fileReadAloudId,
  isFileReadAloudId,
  isReadAloudTextFile,
  spokenFileText,
} from "@t3tools/client-runtime/file-read-aloud";

/** Reads a Markdown or text file aloud through the same player as replies. */
export function FileReadAloudAction(props: {
  readonly id: string;
  readonly contents: string;
  readonly plainText: boolean;
}) {
  const text = spokenFileText(props.contents, props.plainText);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A file changed under its reading no longer matches the words or highlights.
  useEffect(() => {
    const reading = readAloudController.getReadingMarkdown(props.id);
    if (reading !== undefined && reading !== text) readAloudController.stop();
  }, [props.id, text]);
  const settings = useClientSettings((value) => value.readAloud);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const gt = useGT();
  if (settings.provider === "off") return null;
  const action = readAloudButtonAction(state, props.id);
  const label =
    action === "cancel"
      ? gt`Cancel speech generation`
      : action === "stop"
        ? gt`Stop reading`
        : action === "resume"
          ? gt`Resume reading`
          : gt`Read aloud`;
  return (
    <FileSurfaceAction
      label={label}
      pressed={action !== "read"}
      onPress={() => {
        void readAloudController
          .toggle(props.id, text, settings)
          .then(() => toastReadAloudError(props.id, gt`Could not read aloud`));
      }}
    >
      <Volume2Icon className="size-3.5" />
    </FileSurfaceAction>
  );
}

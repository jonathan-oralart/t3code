import { useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useClientSettings } from "~/hooks/useSettings";
import { readAloudController } from "~/speech/readAloud";
import { toastReadAloudError } from "../chat/ReadAloudButton";
import { FileSurfaceAction } from "./fileSurfaceChrome";

/** Not prefixed with a thread key, so reading a file is never taken for reading a reply. */
export const fileReadAloudId = (environmentId: string, cwd: string, relativePath: string) =>
  `file:${environmentId}:${cwd}:${relativePath}`;

export const isReadAloudTextFile = (path: string) => /\.(?:txt|text)$/i.test(path);

/** Reads a Markdown or text file aloud through the same player as replies. */
export function FileReadAloudAction(props: { readonly id: string; readonly contents: string }) {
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
        // Masking keeps offsets, so highlights still land on the rendered file.
        void readAloudController
          .toggle(props.id, maskMarkdownFrontmatter(props.contents), settings)
          .then(() => toastReadAloudError(props.id, gt`Could not read aloud`));
      }}
    >
      <Volume2Icon className="size-3.5" />
    </FileSurfaceAction>
  );
}

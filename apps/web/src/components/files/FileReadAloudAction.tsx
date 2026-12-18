import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useClientSettings } from "~/hooks/useSettings";
import { readAloudController } from "~/speech/readAloud";
import { toastReadAloudError } from "../chat/ReadAloudButton";
import { FileSurfaceAction } from "./fileSurfaceChrome";

const FILE_ID_PREFIX = "file:";

/** Not prefixed with a thread key, so reading a file is never taken for reading a reply. */
export const fileReadAloudId = (environmentId: string, cwd: string, relativePath: string) =>
  `${FILE_ID_PREFIX}${environmentId}:${cwd}:${relativePath}`;

export const isFileReadAloudId = (id: string) => id.startsWith(FILE_ID_PREFIX);

export const isReadAloudTextFile = (path: string) => /\.(?:txt|text)$/i.test(path);

/**
 * What a file is read from. Speech treats it as Markdown, so plain text drops the indents that
 * would make it a code block; Markdown keeps its offsets for the highlights on the rendered file.
 */
const spokenFileText = (contents: string, plainText: boolean) =>
  plainText ? contents.replace(/^[ \t]+/gm, "") : maskMarkdownFrontmatter(contents);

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

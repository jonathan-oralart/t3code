import {
  fileReadAloudId,
  isReadAloudTextFile,
  spokenFileText,
} from "@t3tools/client-runtime/file-read-aloud";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { withMarkdownDefinitions } from "@t3tools/shared/markdownChunks";
import type { LegendListRef } from "@legendapp/list/react-native";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ViewInstance } from "react-native";
import Animated, { FadeInDown, FadeOut } from "react-native-reanimated";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  useContentBottomInset,
  useContentTopInset,
  useUnadjustedBottomInset,
} from "../../components/ui/useBarInset";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";
import { readAloudController } from "../read-aloud/playback";
import { ReadAloudBarControls } from "../read-aloud/ReadAloudBar";
import { alertReadAloudError } from "../read-aloud/ReadAloudButton";
import {
  readAloudFeedScrolled,
  registerReadAloudFeed,
  scrollToReadAloud,
} from "../read-aloud/readAloudFollow";
import { ReadAloudHoldSpeedView } from "../read-aloud/ReadAloudHoldSpeed";
import { ReadAloudMarkdownText } from "../read-aloud/ReadAloudMarkdownText";
import { useReadAloudSettings } from "../read-aloud/useReadAloudSettings";
import { isMarkdownPreviewFile } from "./filePath";

/**
 * Reads a Markdown or text file aloud, as the web file preview does: the reading's id, or null for
 * other files, and its button in the file header. The reading stops when the file closes or
 * changes, since its words and highlights no longer match.
 */
export function useFileReadAloud(file: {
  readonly environmentId: string | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  readonly contents: string | null;
}) {
  const { environmentId, cwd, relativePath, contents } = file;
  const gt = useGT();
  const settings = useReadAloudSettings();
  const plainText = relativePath !== null && isReadAloudTextFile(relativePath);
  const id =
    environmentId !== null &&
    cwd !== null &&
    relativePath !== null &&
    (plainText || isMarkdownPreviewFile(relativePath))
      ? fileReadAloudId(environmentId, cwd, relativePath)
      : null;
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    id === null ? "read" : readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  const text = useMemo(
    () => (id === null || contents === null ? null : spokenFileText(contents, plainText)),
    [id, contents, plainText],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A file changed under its reading no longer matches the words or highlights.
  useEffect(() => {
    if (id === null || text === null) return;
    const reading = readAloudController.getReadingMarkdown(id);
    if (reading !== undefined && reading !== text) readAloudController.stop();
  }, [id, text]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Closing the file stops its reading, which outlives the screen otherwise.
  useEffect(
    () => () => {
      if (id !== null && readAloudController.isReading(id)) readAloudController.stop();
    },
    [id],
  );
  if (id === null || text === null || settings.provider === "off") return { id, action: null };
  return {
    id,
    action: {
      accessibilityLabel:
        action === "cancel"
          ? gt`Cancel speech generation`
          : action === "stop"
            ? gt`Stop reading`
            : action === "resume"
              ? gt`Resume reading`
              : gt`Read aloud`,
      icon: action === "read" || action === "resume" ? "speaker.wave.2" : "stop.fill",
      onPress: () => {
        void readAloudController
          .toggle(id, text, settings)
          .then(() => alertReadAloudError(id, gt`Could not read aloud`));
      },
    } satisfies AppBarAction,
  };
}

/** The file screen's `ScreenContent`, with the player below the file while it is read. */
export function FileReadAloudScreenContent(props: {
  readonly readAloudId: string | null;
  readonly children: ReactNode;
}) {
  const { readAloudId } = props;
  const topInset = useContentTopInset();
  if (readAloudId === null) return <ScreenContent>{props.children}</ScreenContent>;
  return (
    <ScreenContent>
      <ReadAloudHoldSpeedView idPrefix={readAloudId} labelTop={topInset + 12} style={{ flex: 1 }}>
        {props.children}
      </ReadAloudHoldSpeedView>
      <FileReadAloudBar id={readAloudId} />
    </ScreenContent>
  );
}

function FileReadAloudBar({ id }: { readonly id: string }) {
  const bottomInset = useContentBottomInset() + useUnadjustedBottomInset();
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  if (
    state.id !== id ||
    (state.status !== "loading" && state.status !== "playing" && state.status !== "paused")
  )
    return null;
  return (
    <Animated.View
      className="shrink-0 px-3 pt-2"
      style={{ paddingBottom: bottomInset + 8 }}
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
    >
      <ReadAloudBarControls id={id} status={state.status} cached={state.cached} />
    </Animated.View>
  );
}

type ChunkReadAloud = Parameters<typeof ReadAloudMarkdownText>[0]["readAloud"];

/** One chunk of a Markdown file, which read aloud highlights and reads from when it has an id. */
export function FileMarkdownText({
  readAloud,
  ...props
}: SelectableMarkdownTextProps & { readonly readAloud: ChunkReadAloud | undefined }) {
  return readAloud ? (
    <ReadAloudMarkdownText {...props} readAloud={readAloud} />
  ) : (
    <SelectableMarkdownText {...props} />
  );
}

/** Where each rendered chunk sits in the file, whose text is cut at line breaks. */
function chunksReadAloud(
  id: string,
  markdown: string,
  chunks: ReadonlyArray<{ readonly text: string }>,
  definitions: string,
): ReadonlyArray<ChunkReadAloud & { readonly segmentEnd: number }> {
  let nextStart = 0;
  return chunks.map((chunk) => {
    const start = nextStart;
    nextStart += chunk.text.length + 1;
    const text = withMarkdownDefinitions(chunk.text, definitions);
    return {
      id,
      markdown: text,
      fullMarkdown: markdown,
      // The definitions put before the chunk shift its offsets in the file.
      segmentStart: start - (text.length - chunk.text.length),
      segmentEnd: start + chunk.text.length,
      readable: true,
    };
  });
}

/** Connects a chunked Markdown list to read aloud, which can bring the word it reads into view. */
export function useFileReadAloudList(
  id: string | undefined,
  markdown: string,
  chunks: ReadonlyArray<{ readonly text: string }>,
  definitions: string,
) {
  const viewportRef = useRef<ViewInstance>(null);
  const listRef = useRef<LegendListRef>(null);
  const readAloudChunks = useMemo(
    () => (id ? chunksReadAloud(id, markdown, chunks, definitions) : []),
    [id, markdown, chunks, definitions],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this file so read aloud can bring the word it reads back into view
  useEffect(() => {
    if (!id) return;
    let revealing = false;
    return registerReadAloudFeed({
      shows: (reading) => reading === id,
      measure: (callback) =>
        viewportRef.current?.measureInWindow((_x, top, _width, height) =>
          callback({ top, height }),
        ),
      offset: () => listRef.current?.getState().scroll ?? 0,
      scrollBy: (delta) => {
        const list = listRef.current;
        if (list)
          void list.scrollToOffset({
            offset: Math.max(0, list.getState().scroll + delta),
            animated: true,
          });
      },
      reveal: () => {
        const list = listRef.current;
        const highlight = readAloudController.getHighlight();
        if (!list || highlight?.id !== id) return false;
        const index = readAloudChunks.findIndex((chunk) => chunk.segmentEnd > highlight.word.start);
        const { startBuffered, endBuffered } = list.getState();
        if (index === -1 || (index >= startBuffered && index <= endBuffered)) return false;
        revealing = true;
        void list.scrollToIndex({ index, animated: false });
        return true;
      },
      // A revealed chunk can be taller than the screen, so its word is scrolled to once laid out.
      tracked: () => {
        if (!revealing) return;
        revealing = false;
        scrollToReadAloud();
      },
    });
  }, [id, readAloudChunks, viewportRef, listRef]);
  return {
    viewportRef,
    listRef,
    readAloudChunks,
    onScroll: id ? readAloudFeedScrolled : undefined,
  };
}

/** The file header's buttons, with read aloud first so it is one tap away. */
export function withFileReadAloudAction(
  readAloud: AppBarAction | null | undefined,
  actions: ReadonlyArray<AppBarAction> | undefined,
): ReadonlyArray<AppBarAction> | undefined {
  return readAloud ? [readAloud, ...(actions ?? [])] : actions;
}

import {
  readAloudSourceAtShown,
  readAloudTapAtShown,
  type ReadAloudShownOptions,
} from "@t3tools/shared/read-aloud";
import type { RenderedTextChangeEvent, TextPressEvent } from "react-native-enriched-markdown";

// iOS shows a link pill as one placeholder character and a link icon as one with a word joiner, but
// reports taps and selections with the pill's label in its place and the icon left out.
const PLACEHOLDER = /\uFFFC\u2060?/;

/**
 * Whether `text` is `shown` with some text, or none, in place of each placeholder. Placeholders
 * alone, such as an image, would match any text.
 */
function expands(shown: string, text: string) {
  const parts = shown.split(PLACEHOLDER);
  if (parts.length > 1 && !parts.some((part) => /[\p{L}\p{N}]/u.test(part))) return false;
  const last = parts.pop()!;
  const first = parts.shift();
  if (first === undefined) return shown === text;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/** Where the tapped `text` is in the text the view shows: a block, or whole lines of a quote. */
function shownRange(shown: RenderedTextChangeEvent, text: string) {
  // A tap in an iOS table reports the whole text, so two equal tables are told apart.
  if (text === shown.text) return { start: 0, end: text.length };
  const slice = (entry: { readonly start: number; readonly end: number }) =>
    shown.text.slice(entry.start, entry.end);
  const block =
    shown.blocks.find((entry) => slice(entry) === text) ??
    shown.blocks.find((entry) => expands(slice(entry), text));
  if (block) return block;
  const lines = shown.text.split("\n");
  const count = text.split("\n").length;
  let start = 0;
  for (let index = 0; index + count <= lines.length; index++) {
    const quoted = lines.slice(index, index + count).join("\n");
    if (expands(quoted, text)) return { start, end: start + quoted.length };
    start += lines[index]!.length + 1;
  }
  return null;
}

/**
 * Where a tap on a reply reads from: the tapped word, or the block of a line whose tapped part
 * matches no word, such as a formula. Null when nothing on the line is read.
 */
export function readAloudTapSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  tap: TextPressEvent,
  options: ReadAloudShownOptions = {},
) {
  if (!tap.text) return null;
  const range = shownRange(shown, tap.text);
  if (!range) return null;
  // The tap's index counts the labels, so its own text stands in for what the view shows there.
  const text = shown.text.slice(0, range.start) + tap.text + shown.text.slice(range.end);
  return readAloudTapAtShown(markdown, text, range.start + tap.index, options);
}

/** The markdown offset a selection reads from: the first word at or after its start, or null. */
export function readAloudSelectionSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  selection: { readonly text: string; readonly start: number },
  options: ReadAloudShownOptions = {},
) {
  if (!selection.text) return null;
  // The selection is reported within its block, so the block it is in is the one holding it there.
  // Its start counts placeholders but its text has labels, so they are compared up to the first one.
  // A block that shows exactly the selected text wins over one where a placeholder could hold it.
  const exact = shown.blocks.find((entry) =>
    shown.text.slice(entry.start, entry.end).startsWith(selection.text, selection.start),
  );
  const expanded = shown.blocks.find((entry) => {
    const start = entry.start + selection.start;
    if (start >= entry.end) return false;
    const [lead = ""] = shown.text.slice(start, entry.end).split(PLACEHOLDER, 1);
    return lead.length < selection.text.length
      ? selection.text.startsWith(lead) && start + lead.length < entry.end
      : lead.startsWith(selection.text);
  });
  const block = exact ?? expanded;
  const at = block ? block.start + selection.start : shown.text.indexOf(selection.text);
  return at === -1 ? null : readAloudSourceAtShown(markdown, shown.text, at, options);
}

import type { ReadAloudHighlight } from "@t3tools/client-runtime/read-aloud";
import { fileLinkLabelParts } from "@t3tools/shared/fileLinks";
import {
  readAloudFileParts,
  readAloudShownText,
  readAloudSourceAtShown,
  spokenWordAt,
  type ReadAloudCue,
} from "@t3tools/shared/read-aloud";
import { isElementOfAnyWindow } from "../lib/ownerWindow";
import { readAloudController } from "./readAloud";

const BLOCK_HIGHLIGHT = "t3-read-aloud-block";
const WORD_HIGHLIGHT = "t3-read-aloud-word";
const HOVER_HIGHLIGHT = "t3-read-aloud-hover";
/** On the root while a reply is read aloud; the `::highlight` rules match only under it. */
const HIGHLIGHT_MARKER = "data-read-aloud-highlights";
/** Text a listener never hears: controls, icons, labels the UI adds, footnote links, and math markup. */
const UNSPOKEN_SELECTOR =
  "svg, button, [role=button], [data-thread-find-ignore], [aria-hidden=true], .katex, [data-footnote-ref], [data-footnote-backref], .sr-only";
/** A file chip. Read aloud says the ones marked spoken, as the name and lines in their label. */
const FILE_CHIP_SELECTOR = ".chat-markdown-file-link";
const FILE_LABEL_SELECTOR = "[data-slot=context-chip-label]";
/** Where in the timeline the player's way back puts the word being read. */
const RETURN_TARGET = 0.4;
/** The elements read aloud as one block each; matches `rehypeSpeechOffsets`. */
const SPEECH_BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, tr, pre";
/** Elements that keep their own clicks: links, controls, code blocks, and math. */
const INTERACTIVE_SELECTOR =
  "a, button, input, textarea, select, summary, label, pre, [role=button], [role=link], [contenteditable=true], .katex";
/**
 * Rendered formulas, tinted whole through their element's background: a text highlight through
 * their SVG paints over the glyphs it crosses.
 */
const MATH_SELECTOR = "[data-markdown-math]";
/** The scroll containers the player's way back scrolls: the thread and a rendered file. */
const SCROLLER_SELECTOR = ".messages-timeline-scroll, [data-read-aloud-scroller]";

interface HighlightRoot {
  readonly element: HTMLElement;
  readonly start: number;
  readonly end: number;
  /** Characters the root renders before the segment, such as a chunk's shared definitions. */
  readonly shift: number;
  readonly markdown?: string;
}

const roots = new Map<string, Set<HighlightRoot>>();
let highlights: {
  readonly block: Highlight;
  readonly word: Highlight;
  readonly hover: Highlight;
} | null = null;
// Innermost first: a message can scroll its own text inside the timeline.
let scrollers: ReadonlyArray<HTMLElement> = [];
let readingId: string | null = null;
let alignedBlock: { root: HTMLElement; start: number; element: HTMLElement } | null = null;
// The word being read, for the player's way back to it.
let readingRange: Range | null = null;
// Where the word being read is, relative to the view, while it is out of view.
let away: "above" | "below" | null = null;
export type ReadAloudHighlightStrategy =
  | "data-speech-start"
  | "block-by-text"
  | "block-by-text-aligned"
  | "block-edge-fallback"
  | "formula-only"
  | "miss";

export interface ReadAloudHighlightDebug {
  readonly strategy: ReadAloudHighlightStrategy;
  readonly rootConnected: boolean;
  readonly requestedCue: ReadAloudCue | null;
  readonly requestedBlockFirst: ReadAloudCue | null;
  readonly requestedBlockLast: ReadAloudCue | null;
  readonly matchedBlockPreview: string | null;
  readonly matchedWordText: string | null;
  readonly wordMatched: boolean;
  readonly blockRangeFallback: boolean;
}

let lastHighlightDebug: ReadAloudHighlightDebug | null = null;

export const getReadAloudHighlightDebug = () => lastHighlightDebug;

let tinted: HTMLElement[] = [];
// The highlight already brought into view, so painting it again as rows remount does not scroll.
let revealed: ReadAloudHighlight | null = null;
const awayListeners = new Set<() => void>();
// One per mounted timeline; each reveals only replies in its own thread.
const revealers = new Set<(id: string) => boolean>();

function setAway(next: typeof away) {
  if (next === away) return;
  away = next;
  for (const listener of awayListeners) listener();
}

function sideOutside(
  rect: { readonly top: number; readonly bottom: number },
  view: { readonly top: number; readonly bottom: number },
) {
  return rect.bottom < view.top ? "above" : rect.top > view.bottom ? "below" : null;
}

function measureAway() {
  if (!readingId) return setAway(null);
  // Virtualized out of the DOM: it went the way it was last seen going.
  if (!readingRange || scrollers.length === 0 || !readingRange.startContainer.isConnected)
    return setAway(away ?? "below");
  const rect = readingRange.getBoundingClientRect();
  for (const scroller of scrollers) {
    const side = sideOutside(rect, scroller.getBoundingClientRect());
    if (side) return setAway(side);
  }
  setAway(null);
}

/** Which way the word being read is scrolled out of view, if it is; virtualized away counts. */
export const readAloudAway = () => away;
export function subscribeReadAloudAway(listener: () => void) {
  awayListeners.add(listener);
  return () => {
    awayListeners.delete(listener);
  };
}

/** The timeline lends this a way to scroll a reply back in after virtualization dropped it. */
export function setReadAloudRevealer(next: (id: string) => boolean) {
  revealers.add(next);
  return () => {
    revealers.delete(next);
  };
}

/** Brings the word being read back into view; the thread never scrolls to it on its own. */
export function returnToReadAloud() {
  if (!readingId) return;
  if (readingRange?.startContainer.isConnected) return scrollToRange(readingRange);
  for (const reveal of revealers) {
    if (reveal(readingId)) return;
  }
}

/** Not `instanceof Text`: a popped-out thread's document makes text nodes of its own window. */
const isText = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;

const supported = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

/**
 * A ref for the element that renders message `id`'s markdown. Rows mount and unmount as the
 * timeline virtualizes, so the highlight is painted again whenever the row returns.
 */
export function readAloudHighlightRoot(
  id: string,
  segment?: {
    readonly start: number;
    readonly end: number;
    readonly shift?: number;
    readonly markdown?: string;
  },
) {
  return (element: HTMLElement | null) => {
    if (!element || !supported()) return;
    if (!highlights) {
      highlights = { block: new Highlight(), word: new Highlight(), hover: new Highlight() };
      // Thread find paints over read aloud where they overlap.
      highlights.block.priority = -2;
      highlights.word.priority = -1;
      CSS.highlights.set(BLOCK_HIGHLIGHT, highlights.block);
      CSS.highlights.set(WORD_HIGHLIGHT, highlights.word);
      CSS.highlights.set(HOVER_HIGHLIGHT, highlights.hover);
      readAloudController.subscribeHighlight(paint);
      readAloudController.subscribe(markReading);
      markReading();
    }
    const entry: HighlightRoot = {
      element,
      start: segment?.start ?? 0,
      end: segment?.end ?? Number.POSITIVE_INFINITY,
      shift: segment?.shift ?? 0,
      ...(segment?.markdown === undefined ? {} : { markdown: segment.markdown }),
    };
    let entries = roots.get(id);
    if (!entries) {
      entries = new Set();
      roots.set(id, entries);
    }
    entries.add(entry);
    paint();
    return () => {
      entries.delete(entry);
      if (entries.size === 0 && roots.get(id) === entries) roots.delete(id);
    };
  };
}

function activeRoot(id: string, highlight: ReadAloudHighlight): HighlightRoot | null {
  const entries = roots.get(id);
  if (!entries) return null;
  for (const entry of entries) {
    if (!entry.element.isConnected) continue;
    if (highlight.word.start >= entry.start && highlight.word.start < entry.end) return entry;
  }
  for (const entry of entries) {
    if (!entry.element.isConnected) continue;
    if (highlight.block.start < entry.end && highlight.block.end > entry.start) return entry;
  }
  return null;
}

function rootForNode(id: string, node: Node): HighlightRoot | null {
  const entries = roots.get(id);
  if (!entries) return null;
  for (const entry of entries) {
    if (entry.element.isConnected && entry.element.contains(node)) return entry;
  }
  return null;
}

function shiftHighlight(highlight: ReadAloudHighlight, offset: number): ReadAloudHighlight {
  if (offset === 0) return highlight;
  return {
    ...highlight,
    block: {
      ...highlight.block,
      start: Math.max(0, highlight.block.start - offset),
      end: Math.max(0, highlight.block.end - offset),
    },
    word: {
      ...highlight.word,
      start: Math.max(0, highlight.word.start - offset),
      end: Math.max(0, highlight.word.end - offset),
    },
  };
}

function tint(element: HTMLElement, level: "block" | "word") {
  element.dataset.readAloud = level;
  tinted.push(element);
}

/** Adds `range` to `highlight` around the formulas in it, which get the block tint instead. */
function addAroundMath(highlight: Highlight, range: Range) {
  const ancestor = range.commonAncestorContainer;
  const container = isElementOfAnyWindow(ancestor) ? ancestor : ancestor.parentElement;
  let rest = range.cloneRange();
  for (const formula of container?.querySelectorAll<HTMLElement>(MATH_SELECTOR) ?? []) {
    if (!range.intersectsNode(formula)) continue;
    rest.setEndBefore(formula);
    if (!rest.collapsed) highlight.add(rest);
    tint(formula, "block");
    rest = range.cloneRange();
    rest.setStartAfter(formula);
  }
  if (!rest.collapsed) highlight.add(rest);
}

/** The rendered formula whose words are spoken at markdown range `start`..`end`. */
function formulaAt(root: HTMLElement, start: number, end: number) {
  for (const formula of root.querySelectorAll<HTMLElement>(MATH_SELECTOR)) {
    if (Number(formula.dataset.mathStart) < end && Number(formula.dataset.mathEnd) > start)
      return formula;
  }
  return null;
}

/** The hover underline shows as soon as a reply is being read, before its first word is spoken. */
function markReading() {
  const { status } = readAloudController.getSnapshot();
  document.documentElement.toggleAttribute(
    HIGHLIGHT_MARKER,
    status !== "idle" && status !== "error",
  );
}

function paint() {
  if (!highlights) return;
  const highlight = readAloudController.getHighlight();
  highlights.block.clear();
  highlights.word.clear();
  for (const element of tinted) delete element.dataset.readAloud;
  tinted = [];
  if (!highlight) {
    readingId = null;
    alignedBlock = null;
    readingRange = null;
    lastHighlightDebug = null;
    highlights.hover.clear();
    watchScroller(null);
    measureAway();
    return;
  }
  readingId = highlight.id;
  paintHighlight(highlight);
  // Only where a reading the user started begins is brought into view; reading never follows.
  if (highlight.reveal && highlight !== revealed) {
    revealed = highlight;
    afterLayoutSettles(() => {
      if (readingId !== highlight.id) return;
      measureAway();
      if (away) returnToReadAloud();
    });
  }
}

function paintHighlight(highlight: ReadAloudHighlight) {
  if (!highlights) return;
  const matchedRoot = activeRoot(highlight.id, highlight);
  const root = matchedRoot?.element;
  const localHighlight = matchedRoot
    ? shiftHighlight(highlight, matchedRoot.start - matchedRoot.shift)
    : highlight;
  const rootConnected = Boolean(root?.isConnected);
  const found = root?.isConnected
    ? blockElement(root, localHighlight, matchedRoot?.markdown)
    : null;
  const block = found?.element;
  // A word spoken for a formula has no cue: the formula is tinted as one word.
  const formula =
    root?.isConnected && !localHighlight.word.cue
      ? formulaAt(root, localHighlight.word.start, localHighlight.word.end)
      : null;
  if (!block) {
    readingRange = null;
    lastHighlightDebug = {
      strategy: formula ? "formula-only" : "miss",
      rootConnected,
      requestedCue: highlight.word.cue,
      requestedBlockFirst: highlight.block.first,
      requestedBlockLast: highlight.block.last,
      matchedBlockPreview: null,
      matchedWordText: formula ? "[formula]" : null,
      wordMatched: Boolean(formula),
      blockRangeFallback: false,
    };
    if (formula) {
      tint(formula, "word");
      readingRange = document.createRange();
      readingRange.selectNode(formula);
      watchScroller(formula.closest<HTMLElement>(SCROLLER_SELECTOR));
    }
    return measureAway();
  }
  const text = found?.text ?? spokenText(block);
  const first = locate(text, highlight.block.first);
  const last = locate(text, highlight.block.last);
  const word = highlight.word.cue && locate(text, highlight.word.cue);
  // Marks set apart after the last word, as in "Prêt ?", are not in its cue; the tint covers them,
  // but not across a line break, which may start a nested item.
  const tail = last && /^(?:[^\S\n]*[,.;:!?…])+/.exec(text.value.slice(last.end))?.[0].length;
  let blockRange =
    first && last && first.start < last.end
      ? range(text, first.start, last.end + (tail || 0))
      : null;
  const blockRangeFallback = !blockRange;
  if (!blockRange) {
    blockRange = document.createRange();
    blockRange.selectNodeContents(block);
    // A list item's own words end where a block nested in it starts.
    const nested = found?.text && block.querySelector(SPEECH_BLOCK_SELECTOR);
    if (nested) blockRange.setEndBefore(nested);
  }
  addAroundMath(highlights.block, blockRange);
  const wordRange = word ? range(text, word.start, word.end) : null;
  if (wordRange) highlights.word.add(wordRange);
  const formulaRange = formula && document.createRange();
  if (formula && formulaRange) {
    tint(formula, "word");
    formulaRange.selectNode(formula);
  }
  const compactBlock = text.value.replace(/\s+/g, " ").trim();
  lastHighlightDebug = {
    strategy: found?.strategy ?? "miss",
    rootConnected,
    requestedCue: highlight.word.cue,
    requestedBlockFirst: highlight.block.first,
    requestedBlockLast: highlight.block.last,
    matchedBlockPreview:
      compactBlock.length > 90 ? `${compactBlock.slice(0, 87)}...` : compactBlock,
    matchedWordText: wordRange ? wordRange.toString() : formula ? "[formula]" : null,
    wordMatched: Boolean(wordRange || formula),
    blockRangeFallback,
  };
  watchScroller(block.closest<HTMLElement>(SCROLLER_SELECTOR));
  readingRange = wordRange ?? formulaRange ?? blockRange;
  measureAway();
}

/**
 * Runs `then` once the scroller holds still for a few frames. The player appears as reading starts,
 * and a timeline at its end pins itself there again, which would cancel a scroll started sooner.
 */
function afterLayoutSettles(then: () => void) {
  let last = "";
  let still = 0;
  let frames = 0;
  const check = () => {
    const scroller = scrollers.at(-1);
    const now = scroller
      ? `${scroller.scrollTop}:${scroller.clientHeight}:${scroller.scrollHeight}`
      : "";
    still = now === last ? still + 1 : 0;
    last = now;
    if (still >= 3 || ++frames > 60) then();
    else requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
}

/** The block's element, by markdown range then by text; a tight item's own words come with it. */
function blockElement(
  root: HTMLElement,
  highlight: ReadAloudHighlight,
  segmentMarkdown?: string,
): {
  readonly element: HTMLElement | undefined;
  readonly text?: SpokenText;
  readonly strategy: ReadAloudHighlightStrategy;
} {
  const { block } = highlight;
  let best: { element: HTMLElement; start: number } | null = null;
  for (const element of root.querySelectorAll<HTMLElement>("[data-speech-start]")) {
    const start = Number(element.dataset.speechStart);
    const end = Number(element.dataset.speechEnd);
    // Document order puts descendants after ancestors, so a tie goes to the inner one.
    if (start <= block.start && end >= block.end && (!best || start >= best.start))
      best = { element, start };
  }
  // Only a tight list item shows its own words bare, on its first line, before the blocks nested in
  // it; a loose one wraps them in paragraphs, and a quote or sublist has its own element.
  const markdown = segmentMarkdown ?? readAloudController.getReadingMarkdown(highlight.id);
  if (best && !markdown?.slice(best.start, block.start).includes("\n")) {
    const text = spokenText(best.element, true);
    if (text.value.trim()) return { element: best.element, text, strategy: "data-speech-start" };
  }
  const byText = blockElementByText(root, highlight, best?.element, segmentMarkdown);
  if (byText) return byText;
  return {
    element: best?.element,
    strategy: best?.element ? "data-speech-start" : "miss",
  };
}

/**
 * Words writes source positions only on list items, so paragraphs, headings and table rows
 * carry no range. Take the innermost block in `scope` whose text holds the block's first and
 * last words; inside a ranged block, only the blocks no nearer range claims.
 */
function blockElementByText(
  root: HTMLElement,
  highlight: ReadAloudHighlight,
  scope = root,
  segmentMarkdown?: string,
): { readonly element: HTMLElement; readonly strategy: ReadAloudHighlightStrategy } | null {
  const { block } = highlight;
  if (
    alignedBlock?.root === root &&
    alignedBlock.start === block.start &&
    root.contains(alignedBlock.element)
  ) {
    return { element: alignedBlock.element, strategy: "block-by-text-aligned" };
  }
  // A block shown only as math has no text to match; its formula is tinted instead.
  const { first: firstCue, last: lastCue } = block;
  if (!firstCue || !lastCue) return null;
  const candidates = [...scope.querySelectorAll<HTMLElement>(SPEECH_BLOCK_SELECTOR)]
    .filter((element) => !element.querySelector(SPEECH_BLOCK_SELECTOR))
    .filter((element) => scope === root || element.closest("[data-speech-start]") === scope)
    .map((element) => ({ element, text: spokenText(element) }));
  const matches = candidates.filter(({ text }) => {
    const first = locate(text, firstCue);
    const last = locate(text, lastCue);
    return first && last && first.start <= last.start;
  });
  // Cues distinguish words within a block. Align the whole reply when several blocks match.
  if (matches.length > 1) {
    const markdown = segmentMarkdown ?? readAloudController.getReadingMarkdown(highlight.id);
    if (markdown !== undefined) {
      const shown = spokenText(root);
      const mapping = readAloudShownText(markdown, shown.value, {
        math: root.querySelector(MATH_SELECTOR) !== null,
      })(highlight);
      const anchor = mapping.word ?? mapping.block;
      const target = anchor && point(shown, anchor.start, false);
      const element = target?.node.parentElement?.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
      if (element && matches.some((match) => match.element === element)) {
        alignedBlock = { root, start: block.start, element };
        return { element, strategy: "block-by-text-aligned" };
      }
    }
  }
  if (matches[0]) return { element: matches[0].element, strategy: "block-by-text" };
  // A chip or rendered formula can show an end word differently from how it is
  // spoken; the block still starts or ends with the other one.
  const edge = (text: string) => text.trim().replace(/[^\p{L}\p{N}]+$/u, "");
  const edgeElement =
    candidates.find(({ text }) => text.value.trimStart().startsWith(firstCue.text))?.element ??
    candidates.find(({ text }) => edge(text.value).endsWith(edge(lastCue.text)))?.element ??
    null;
  return edgeElement ? { element: edgeElement, strategy: "block-edge-fallback" } : null;
}

/**
 * The markdown offset where reading from a point in message `id`'s rendered markdown starts, such
 * as a clicked word or the start of a selection, or null when the point maps to no spoken word.
 * The point's words are matched to the reply's. Words writes a source range only on some blocks;
 * when a block has one, a match outside it falls back to the block's start.
 */
export function readAloudSourceAt(id: string, markdown: string, node: Node, offset: number) {
  const entry = rootForNode(id, node);
  if (!entry) return null;
  const root = entry.element;
  const localMarkdown = entry.markdown ?? markdown;
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  const block = element?.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
  const own =
    block && root.contains(block) && block.dataset.speechStart !== undefined
      ? { start: Number(block.dataset.speechStart), end: Number(block.dataset.speechEnd) }
      : null;
  const text = spokenText(root);
  const at = textOffset(text, node, offset);
  const from =
    at === null
      ? null
      : readAloudSourceAtShown(localMarkdown, text.value, at, {
          math: root.querySelector(MATH_SELECTOR) !== null,
        });
  const local = !own
    ? from
    : from !== null && from >= own.start && from < own.end
      ? from
      : own.start;
  return local === null ? null : entry.start - entry.shift + local;
}

/** The word under a pointer in message `id` while it is read aloud, as a DOM range. */
function wordAtPoint(id: string, event: MouseEvent) {
  const target = event.target;
  if (
    !readAloudController.isReading(id) ||
    !isElementOfAnyWindow(target) ||
    target.closest(INTERACTIVE_SELECTOR) ||
    target.closest(UNSPOKEN_SELECTOR)
  )
    return null;
  // A popped-out thread renders in another window's document, which owns its own coordinates.
  const caret = caretAt(target.ownerDocument, event.clientX, event.clientY);
  if (!caret || !isText(caret.node)) return null;
  const entry = rootForNode(id, caret.node);
  if (!entry) return null;
  const { start, end } = spokenWordAt(caret.node.data, caret.offset);
  if (start === end) return null;
  const word = document.createRange();
  word.setStart(caret.node, start);
  word.setEnd(caret.node, end);
  // A caret lands on the nearest word even past the end of a line; only the word itself counts.
  const box = word.getBoundingClientRect();
  return event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom
    ? word
    : null;
}

function caretAt(document: Document, x: number, y: number) {
  if ("caretPositionFromPoint" in document) {
    const position = document.caretPositionFromPoint(x, y);
    return position && { node: position.offsetNode, offset: position.offset };
  }
  const legacy = (
    document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
  ).caretRangeFromPoint?.(x, y);
  return legacy ? { node: legacy.startContainer, offset: legacy.startOffset } : null;
}

/** While message `id` is read aloud and Alt is held, marks the word a click would read from. */
export function hoverReadAloudWord(id: string, event: MouseEvent) {
  if (!highlights) return;
  const word = event.altKey ? wordAtPoint(id, event) : null;
  highlights.hover.clear();
  if (word) highlights.hover.add(word);
  const entry = isElementOfAnyWindow(event.target) ? rootForNode(id, event.target) : null;
  if (entry) entry.element.style.cursor = word ? "pointer" : "";
}

export function clearReadAloudHover(id: string) {
  highlights?.hover.clear();
  const entries = roots.get(id);
  if (!entries) return;
  for (const entry of entries) entry.element.style.cursor = "";
}

/**
 * While message `id` is read aloud, an Alt-click (Option on a Mac) on one of its words reads from
 * that word, playing if paused. Plain clicks are left for selecting text to cite, and links,
 * controls and code blocks keep their behavior.
 */
export function jumpReadAloudOnClick(id: string, markdown: string, event: MouseEvent) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.detail > 1 ||
    !event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !readAloudController.isReading(id) ||
    (event.view ?? window).getSelection()?.isCollapsed === false
  )
    return null;
  const target = event.target;
  if (!isElementOfAnyWindow(target) || target.closest(INTERACTIVE_SELECTOR)) return null;
  const word = wordAtPoint(id, event);
  if (word) {
    const from = readAloudSourceAt(id, markdown, word.startContainer, word.startOffset);
    if (from !== null) return readAloudController.seek(id, from, true);
  }
  const block = target.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
  const from = block ? readAloudSourceAt(id, markdown, block, 0) : null;
  return from === null ? null : readAloudController.jump(id, from);
}

/** The text cues are searched in, and the stretch of a text node behind each piece of it. */
type SpokenText = {
  readonly value: string;
  readonly nodes: ReadonlyArray<{
    readonly node: Text;
    readonly at: number;
    readonly from: number;
    readonly length: number;
  }>;
};

/**
 * The stretches of a text node that are spoken. A file's chip or path holds its name and lines
 * among text that is not said, such as a folder or the chip's `L`, which no cue counts.
 */
function spokenParts(node: Text, block: HTMLElement) {
  const parent = node.parentElement;
  const chip = parent?.closest<HTMLElement>(FILE_CHIP_SELECTOR);
  if (chip && block.contains(chip))
    return "spokenFile" in chip.dataset && parent?.matches(FILE_LABEL_SELECTOR)
      ? fileLinkLabelParts(node.data)
      : [];
  const unspoken = parent?.closest(UNSPOKEN_SELECTOR);
  if (unspoken && block.contains(unspoken)) return [];
  const path = parent?.localName === "code" && !parent.closest("pre");
  return (path && readAloudFileParts(node.data)) || [{ start: 0, end: node.length }];
}

function spokenText(block: HTMLElement, own = false): SpokenText {
  const nodes: Array<SpokenText["nodes"][number]> = [];
  let value = "";
  let previous: Element | null = null;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!isText(node)) continue;
    // `own` reads a list item's own words, which end where a block nested in it starts.
    if (own && node.parentElement?.closest(SPEECH_BLOCK_SELECTOR) !== block) break;
    for (const [index, part] of spokenParts(node, block).entries()) {
      // Table cells and blocks render apart but hold no whitespace between them, which would run
      // "Edit" and "edit" together into one word no spoken word matches.
      const container = node.parentElement?.closest(`td, th, ${SPEECH_BLOCK_SELECTOR}`) ?? null;
      if (container !== previous && value && !/\s$/.test(value)) value += "\n";
      else if (index) value += " ";
      previous = container;
      nodes.push({ node, at: value.length, from: part.start, length: part.end - part.start });
      value += node.data.slice(part.start, part.end);
    }
  }
  return { value, nodes };
}

/** The offset in `text` of a DOM point, or of the first spoken text after it. */
function textOffset(text: SpokenText, node: Node, offset: number) {
  const at = document.createRange();
  at.setStart(node, offset);
  for (const entry of text.nodes) {
    if (entry.node === node && offset <= entry.from + entry.length)
      return entry.at + Math.max(offset - entry.from, 0);
    if (at.comparePoint(entry.node, 0) > 0) return entry.at;
  }
  return null;
}

/** The cue's place in the rendered text: its `occurrence`-th appearance, counted as the cue was. */
function locate(text: SpokenText, cue: ReadAloudCue | null) {
  if (!cue) return null;
  let at = text.value.indexOf(cue.text);
  for (let seen = 0; at !== -1 && seen < cue.occurrence; seen++)
    at = text.value.indexOf(cue.text, at + cue.text.length);
  return at === -1 ? null : { start: at, end: at + cue.text.length };
}

function point(text: SpokenText, offset: number, end: boolean) {
  for (let index = text.nodes.length - 1; index >= 0; index--) {
    const entry = text.nodes[index];
    if (entry && (entry.at < offset || (!end && entry.at === offset)))
      return { node: entry.node, offset: entry.from + Math.min(offset - entry.at, entry.length) };
  }
  return null;
}

function range(text: SpokenText, start: number, end: number) {
  const from = point(text, start, false);
  const to = point(text, end, true);
  if (!from || !to) return null;
  const result = document.createRange();
  result.setStart(from.node, from.offset);
  result.setEnd(to.node, to.offset);
  return result;
}

function scrollToRange(target: Range) {
  const rect = target.getClientRects()[0] ?? target.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";
  // Smooth scrolls land later, so an outer scroller aims at where the inner ones will leave the word.
  let moved = 0;
  for (const scroller of scrollers) {
    const view = scroller.getBoundingClientRect();
    const top = rect.top - moved;
    if (!sideOutside({ top, bottom: rect.bottom - moved }, view)) continue;
    const scrollTop = Math.min(
      Math.max(scroller.scrollTop + top - (view.top + view.height * RETURN_TARGET), 0),
      scroller.scrollHeight - scroller.clientHeight,
    );
    moved += scrollTop - scroller.scrollTop;
    scroller.scrollTo({ top: scrollTop, behavior });
  }
}

// The text moved under the pointer, so the hovered word may no longer be the one under it.
const onScroll = () => {
  highlights?.hover.clear();
  measureAway();
};

function watchScroller(next: HTMLElement | null) {
  if (next === (scrollers[0] ?? null)) return;
  for (const scroller of scrollers) scroller.removeEventListener("scroll", onScroll);
  const chain: HTMLElement[] = [];
  for (
    let element = next;
    element;
    element = element.parentElement?.closest<HTMLElement>(SCROLLER_SELECTOR) ?? null
  )
    chain.push(element);
  scrollers = chain;
  for (const scroller of chain) scroller.addEventListener("scroll", onScroll, { passive: true });
}

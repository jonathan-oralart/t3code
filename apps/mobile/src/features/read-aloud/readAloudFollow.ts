/** Where in the feed the player's way back puts the line read. As on the web. */
const RETURN_TARGET = 0.4;

/** A vertical span in window coordinates. */
export interface ReadAloudSpan {
  readonly top: number;
  readonly height: number;
}

/** The thread feed read aloud scrolls: its visible area, scroll offset, and a relative scroll. */
export interface ReadAloudFeed {
  readonly measure: (callback: (view: ReadAloudSpan) => void) => void;
  readonly offset: () => number;
  readonly scrollBy: (delta: number) => void;
  /** Whether the reading `id` shows here, for a file that covers the thread it was opened from. */
  readonly shows?: (id: string) => boolean;
  /** Scrolls to the part being read if the list unmounted it, or returns false if it is mounted. */
  readonly reveal?: () => boolean;
  /** The line read was measured. */
  readonly tracked?: () => void;
}

/** Which way the word read lies when it is outside the feed's visible area. */
export type ReadAloudAway = "above" | "below";

/**
 * Where `target`, measured at feed scroll `offset`, lies at feed scroll `now`: outside `view`
 * above or below it, or null while any of it shows.
 */
function readAloudAway(input: {
  readonly target: ReadAloudSpan;
  readonly offset: number;
  readonly now: number;
  readonly view: ReadAloudSpan;
}): ReadAloudAway | null {
  const top = input.target.top - (input.now - input.offset);
  if (top + input.target.height < input.view.top) return "above";
  if (top > input.view.top + input.view.height) return "below";
  return null;
}

let feed: ReadAloudFeed | null = null;
// The last line read and where the feed was scrolled then, so scrolling can tell if it left view.
let lastRead: {
  readonly id: string;
  readonly target: ReadAloudSpan;
  readonly offset: number;
} | null = null;
let lastView: ReadAloudSpan | null = null;
let away: { readonly id: string; readonly side: ReadAloudAway } | null = null;
const awayListeners = new Set<() => void>();

function updateAway() {
  const side =
    lastRead && lastView && feed
      ? readAloudAway({ ...lastRead, now: feed.offset(), view: lastView })
      : null;
  const next = lastRead && side ? { id: lastRead.id, side } : null;
  if (next?.id === away?.id && next?.side === away?.side) return;
  away = next;
  for (const listener of awayListeners) listener();
}

/** The mounted thread feed; read aloud only reads replies on screen, so there is one. */
export function registerReadAloudFeed(next: ReadAloudFeed) {
  const covered = feed;
  feed = next;
  return () => {
    if (feed !== next) return;
    feed = covered;
    lastRead = null;
    updateAway();
  };
}

/** The feed scrolled, so the line read may have left or come back into view. */
export function readAloudFeedScrolled() {
  if (lastRead) updateAway();
}

/** The message whose line read is scrolled out of view, and which way it lies, or null. */
export function getReadAloudAway() {
  return away;
}

export function subscribeReadAloudAway(listener: () => void) {
  awayListeners.add(listener);
  return () => {
    awayListeners.delete(listener);
  };
}

/** Scrolls the line read back into view; the feed never scrolls to it on its own. */
export function scrollToReadAloud() {
  const current = feed;
  if (!current || !lastRead || !lastView) return;
  if (current.reveal?.()) return;
  const top = lastRead.target.top - (current.offset() - lastRead.offset);
  current.scrollBy(top - (lastView.top + lastView.height * RETURN_TARGET));
}

/** Records where the line read in message `id` is, in window coordinates, for the way back. */
export function trackReadAloud(id: string, target: ReadAloudSpan) {
  const current = feed;
  if (current?.shows?.(id) === false) return;
  current?.measure((view) => {
    lastRead = { id, target, offset: current.offset() };
    lastView = view;
    updateAway();
    current.tracked?.();
  });
}

import { useEffect, useState } from "react";
import { useStableCallback } from "../lib/useStableCallback";
import {
  getComposerDraftSnapshot,
  type ComposerDraftInsertion,
} from "../state/use-composer-drafts";

export interface ComposerChipOpening {
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly original: string;
}

// Several editors can show one draft (linked threads stay mounted); the newest one takes requests.
const listeners = new Map<string, Array<(opening: ComposerChipOpening) => void>>();

/** Opens the quote sheet for a chip just inserted into a draft. False when no editor shows it. */
export function requestComposerCitationSheet(draftKey: string, opening: ComposerChipOpening) {
  const listener = listeners.get(draftKey)?.at(-1);
  listener?.(opening);
  return listener !== undefined;
}

/** Called right after inserting `value` (`prefix`, the chip, then one space) at `target`. */
export function openCitedQuoteSheet(
  draftKey: string,
  target: ComposerDraftInsertion,
  prefix: string,
  value: string,
) {
  const { text } = getComposerDraftSnapshot(draftKey);
  const source = value.slice(prefix.length, -1);
  const start = target.start + prefix.length;
  const end = start + source.length;
  if (text.slice(start, end) !== source) return false;
  return requestComposerCitationSheet(draftKey, {
    source,
    start,
    end,
    original: text,
  });
}

/** Returns whether an opened chip came from a cite request, so its sheet focuses the comment. */
export function useComposerCitationSheetRequests<Opened extends object>(
  draftKey: string | null | undefined,
  open: (opening: ComposerChipOpening) => Opened,
) {
  const [requested, setRequested] = useState<Opened | null>(null);
  const openLatest = useStableCallback(open);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this editor as the target for cite requests sent from the thread feed
  useEffect(() => {
    if (!draftKey) return;
    const listener = (opening: ComposerChipOpening) => setRequested(openLatest(opening));
    listeners.set(draftKey, [...(listeners.get(draftKey) ?? []), listener]);
    return () => {
      const rest = (listeners.get(draftKey) ?? []).filter((entry) => entry !== listener);
      if (rest.length > 0) listeners.set(draftKey, rest);
      else listeners.delete(draftKey);
    };
  }, [draftKey, openLatest]);
  return (opened: Opened | null) => opened !== null && opened === requested;
}

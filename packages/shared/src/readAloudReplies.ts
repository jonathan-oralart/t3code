import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "./toolOutput.ts";
import {
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

/** Blank line separating contiguous assistant messages joined into one read-aloud reply. */
const READ_ALOUD_SEGMENT_SEPARATOR = "\n\n";

export interface ReadAloudTextSegment {
  readonly id: string;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/** Joins consecutive reply segments while recording each segment's exact UTF-16 span. */
export function joinReadAloudSegments(
  segments: ReadonlyArray<{ readonly id: string; readonly text: string }>,
): {
  readonly text: string;
  readonly segments: ReadonlyArray<ReadAloudTextSegment>;
} {
  let text = "";
  const located: ReadAloudTextSegment[] = [];
  for (const segment of segments) {
    if (located.length > 0) text += READ_ALOUD_SEGMENT_SEPARATOR;
    const start = text.length;
    text += segment.text;
    located.push({ id: segment.id, text: segment.text, start, end: text.length });
  }
  return { text, segments: located };
}

export interface ReadAloudTimelineRowInfo {
  readonly messageId: string;
  readonly text: string;
  readonly runId: string | null;
  readonly streaming: boolean;
  /** True when this row owns the reply's meta footer (Read Aloud button, timestamp). */
  readonly isTerminal: boolean;
}

export interface ReadAloudReplyGroupEntry {
  /** Message id of the terminal row that owns this group's read-aloud button. */
  readonly groupMessageId: string;
  /** Combined markdown read aloud for the contiguous reply group. */
  readonly text: string;
  /** UTF-16 offset where this row's text starts inside `text`. */
  readonly segmentStart: number;
  /** UTF-16 offset where this row's text ends inside `text`. */
  readonly segmentEnd: number;
  /** True when the group is finished and has spoken text. */
  readonly readable: boolean;
}

/**
 * Groups contiguous finished assistant rows in the same run that share one terminal footer,
 * including text sent with `send_to_user`, into a single read-aloud utterance so clicking Play or jumping reads the whole visible reply.
 */
export function collectContiguousReadAloudGroups<Row>(
  rows: ReadonlyArray<Row>,
  inspect: (row: Row) => ReadAloudTimelineRowInfo | null,
): ReadonlyMap<string, ReadAloudReplyGroupEntry> {
  const groups = new Map<string, ReadAloudReplyGroupEntry>();
  let pending: Array<{
    readonly messageId: string;
    readonly text: string;
    readonly runId: string | null;
  }> = [];

  const flushStandalone = () => {
    for (const item of pending) {
      groups.set(item.messageId, {
        groupMessageId: item.messageId,
        text: item.text,
        segmentStart: 0,
        segmentEnd: item.text.length,
        readable: item.text.trim().length > 0,
      });
    }
    pending = [];
  };

  for (const row of rows) {
    const info = inspect(row);
    if (info === null) {
      flushStandalone();
      continue;
    }
    if (info.streaming || info.text.trim().length === 0) {
      flushStandalone();
      groups.set(info.messageId, {
        groupMessageId: info.messageId,
        text: info.text,
        segmentStart: 0,
        segmentEnd: info.text.length,
        readable: false,
      });
      continue;
    }
    if (pending.length > 0 && pending[0]!.runId !== info.runId) {
      flushStandalone();
    }
    pending.push({ messageId: info.messageId, text: info.text, runId: info.runId });
    if (info.isTerminal) {
      const joined = joinReadAloudSegments(
        pending.map((item) => ({ id: item.messageId, text: item.text })),
      );
      for (const segment of joined.segments) {
        groups.set(segment.id, {
          groupMessageId: info.messageId,
          text: joined.text,
          segmentStart: segment.start,
          segmentEnd: segment.end,
          readable: true,
        });
      }
      pending = [];
    }
  }
  flushStandalone();
  return groups;
}

/** Changes only when a row joins, leaves or moves within a multi-message group, so cached rows can refresh on it. */
export function readAloudGroupRowsKey(
  groups: ReadonlyMap<string, ReadAloudReplyGroupEntry>,
): string {
  let key = "";
  for (const [id, group] of groups) {
    if (group.segmentEnd - group.segmentStart === group.text.length) continue;
    key += `${id}:${group.groupMessageId}:${group.segmentStart}:${group.text.length};`;
  }
  return key;
}

export interface LatestReadableAssistantReply {
  readonly messageId: string;
  readonly text: string;
}

function isVisibleReplyDivider(item: OrchestrationV2TurnItem): boolean {
  if (
    item.type === "user_message" ||
    item.type === "proposed_plan" ||
    item.type === "user_input_request" ||
    item.type === "notification" ||
    item.type === "error"
  ) {
    return true;
  }
  return item.status === "failed";
}

function itemToTurnFoldReplyEntry(item: OrchestrationV2TurnItem): TurnFoldReplyEntry | null {
  if (item.type === "assistant_message") {
    return {
      kind: "assistant",
      id: item.id,
      text: item.text,
      phase: item.phase,
      delivery: item.delivery,
    };
  }
  if (item.type === "user_message") return { kind: "steer" };
  if (item.type === "user_input_request") return { kind: "question-answer" };
  return turnItemFoldReplyEntry(item);
}

/**
 * Finds the latest finished assistant reply in a thread's turn items, including any immediately
 * preceding visible retained assistant messages and `send_to_user` text from the same run so shortcuts and prewarming
 * read the exact same text as the timeline's Read Aloud button.
 */
export function latestReadableAssistantReplyFromItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    /** Return null when the latest message item is still streaming or not an assistant reply. */
    readonly requireLatestMessageFinished?: boolean;
  },
): LatestReadableAssistantReply | null {
  let terminalIndex = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (options?.requireLatestMessageFinished) {
      if (
        item.type !== "user_message" &&
        item.type !== "assistant_message" &&
        item.type !== "proposed_plan"
      ) {
        continue;
      }
      if (item.type !== "assistant_message" || item.streaming || item.text.trim().length === 0) {
        return null;
      }
      terminalIndex = index;
      break;
    }
    if (item.type === "assistant_message" && item.text.trim().length > 0) {
      terminalIndex = index;
      break;
    }
  }
  if (terminalIndex === -1) return null;

  const terminal = items[terminalIndex]!;
  if (terminal.type !== "assistant_message") return null;

  if (terminal.runId === null) {
    const segments: Array<{ readonly id: string; readonly text: string }> = [
      { id: terminal.messageId, text: terminal.text },
    ];
    for (let index = terminalIndex - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      if (item.runId !== null || item.type !== "assistant_message") break;
      if (!item.streaming && item.text.trim().length > 0) {
        segments.unshift({ id: item.messageId, text: item.text });
      }
    }
    return {
      messageId: terminal.messageId,
      text: joinReadAloudSegments(segments).text,
    };
  }

  const runItems: OrchestrationV2TurnItem[] = [];
  for (let index = 0; index <= terminalIndex; index += 1) {
    const item = items[index]!;
    if (item.runId === terminal.runId) runItems.push(item);
  }
  const replyEntries: TurnFoldReplyEntry[] = [];
  for (const item of runItems) {
    const entry = itemToTurnFoldReplyEntry(item);
    if (entry !== null) replyEntries.push(entry);
  }
  const retainedIds = selectRetainedTurnFoldAssistantIds(replyEntries);

  const segments: Array<{ readonly id: string; readonly text: string }> = [
    { id: terminal.messageId, text: terminal.text },
  ];
  for (let index = runItems.length - 2; index >= 0; index -= 1) {
    const item = runItems[index]!;
    if (item.type === "assistant_message") {
      if (
        !item.streaming &&
        item.text.trim().length > 0 &&
        (item.phase === "final_answer" || retainedIds.has(item.id))
      ) {
        segments.unshift({ id: item.messageId, text: item.text });
      }
      continue;
    }
    if (isVisibleReplyDivider(item)) break;
    const sentMessage =
      item.type === "dynamic_tool" && item.status === "completed"
        ? sentMessageFromToolItem(item)
        : undefined;
    if (sentMessage !== undefined) segments.unshift({ id: item.id, text: sentMessage });
  }

  return {
    messageId: terminal.messageId,
    text: joinReadAloudSegments(segments).text,
  };
}

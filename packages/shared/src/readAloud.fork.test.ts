import { expect, it } from "vite-plus/test";
import { readAloudPosition, readAloudSpeech } from "./readAloud.ts";
import {
  collectContiguousReadAloudGroups,
  joinReadAloudSegments,
  latestReadableAssistantReplyFromItems,
} from "./readAloudReplies.ts";
import { readAloudSentenceStarts, readAloudStepStart } from "./readAloudSentences.ts";

it("reads git commit hashes as commit plus 3 chars and cues the displayed hash", () => {
  const markdown =
    "1. New order + two-jaw pre-prep (`5bf42fa6b`)\n2. Landed commit `7b21b18b7` and 5bf42fa6b, ignoring #3b82f6, deadbeef, 1234567, and 5bf42fa6-1234-5678-9abc-def012345678.";
  const speech = readAloudSpeech(markdown, true);
  expect(speech.text).toBe(
    "New order + two-jaw pre-prep (commit 5bf).\nLanded commit 7b2 and commit 5bf, ignoring #3b82f6, deadbeef, 1234567, and 5bf42fa6-1234-5678-9abc-def012345678.",
  );
  const openCommit = speech.text.indexOf("(commit");
  const commitPos = readAloudPosition(speech, openCommit, openCommit + "(commit".length);
  expect(commitPos?.word.cue).toEqual({ text: "(5bf42fa6b", occurrence: 0 });
  expect(commitPos?.block.last).toEqual({ text: "5bf42fa6b)", occurrence: 0 });
  const shortHash = speech.text.indexOf("5bf).");
  expect(readAloudPosition(speech, shortHash, shortHash + "5bf).".length)?.word.cue).toEqual({
    text: "5bf42fa6b)",
    occurrence: 0,
  });
  // Repeated commit hashes in the same block keep distinct occurrence indices.
  const dup = readAloudSpeech("Compare `5bf42fa6b` and `5bf42fa6b`.", true);
  expect(dup.text).toBe("Compare commit 5bf and commit 5bf.");
  const firstShort = dup.text.indexOf("5bf");
  const secondCommit = dup.text.lastIndexOf("commit");
  const secondShort = dup.text.lastIndexOf("5bf.");
  expect(readAloudPosition(dup, firstShort, firstShort + 3)?.word.cue).toEqual({
    text: "5bf42fa6b",
    occurrence: 0,
  });
  expect(readAloudPosition(dup, secondCommit, secondCommit + "commit".length)?.word.cue).toEqual({
    text: "5bf42fa6b",
    occurrence: 1,
  });
  expect(readAloudPosition(dup, secondShort, secondShort + "5bf.".length)?.word.cue).toEqual({
    text: "5bf42fa6b.",
    occurrence: 0,
  });
});

it("steps backward and forward across lines and sentences", () => {
  const text = "Heading.\nFirst sentence. Second sentence.\nFinal item.";
  expect(readAloudSentenceStarts(text)).toEqual([
    0,
    text.indexOf("First"),
    text.indexOf("Second"),
    text.indexOf("Final"),
  ]);
  expect(readAloudStepStart(text, text.indexOf("sentence.") + 2, 1)).toBe(text.indexOf("Second"));
  expect(readAloudStepStart(text, text.indexOf("Second") + 3, -1)).toBe(text.indexOf("First"));
  expect(readAloudStepStart(text, text.indexOf("First"), -1)).toBe(0);
  expect(readAloudStepStart(text, 3, -1)).toBe(0);
  expect(readAloudStepStart(text, text.indexOf("Final"), 1)).toBeUndefined();
});

it("joins contiguous finished assistant rows in the same run into one read-aloud group", () => {
  const joined = joinReadAloudSegments([
    { id: "m1", text: "First update." },
    { id: "m2", text: "\n\nSecond update." },
  ]);
  expect(joined.text).toBe("First update.\n\n\n\nSecond update.");
  expect(joined.segments.map((segment) => joined.text.slice(segment.start, segment.end))).toEqual([
    "First update.",
    "\n\nSecond update.",
  ]);

  type Row =
    | { kind: "work" }
    | {
        kind: "assistant";
        id: string;
        text: string;
        runId: string | null;
        streaming?: boolean;
        isTerminal: boolean;
      };
  const rows: ReadonlyArray<Row> = [
    { kind: "assistant", id: "a1", text: "Staging update now.", runId: "r1", isTerminal: false },
    { kind: "assistant", id: "a2", text: "\n\nUpdate staged.", runId: "r1", isTerminal: true },
    { kind: "work" },
    { kind: "assistant", id: "b1", text: "Before divider.", runId: "r2", isTerminal: false },
    { kind: "work" },
    { kind: "assistant", id: "b2", text: "After divider.", runId: "r2", isTerminal: true },
  ];
  const groups = collectContiguousReadAloudGroups(rows, (row) =>
    row.kind === "assistant"
      ? {
          messageId: row.id,
          text: row.text,
          runId: row.runId,
          streaming: Boolean(row.streaming),
          isTerminal: row.isTerminal,
        }
      : null,
  );
  expect(groups.get("a1")).toEqual({
    groupMessageId: "a2",
    text: "Staging update now.\n\n\n\nUpdate staged.",
    segmentStart: 0,
    segmentEnd: "Staging update now.".length,
    readable: true,
  });
  expect(groups.get("a2")).toEqual({
    groupMessageId: "a2",
    text: "Staging update now.\n\n\n\nUpdate staged.",
    segmentStart: "Staging update now.\n\n".length,
    segmentEnd: "Staging update now.\n\n\n\nUpdate staged.".length,
    readable: true,
  });
  expect(groups.get("b2")).toEqual({
    groupMessageId: "b2",
    text: "After divider.",
    segmentStart: 0,
    segmentEnd: "After divider.".length,
    readable: true,
  });
});

it("includes preceding retained same-run assistant replies in latestReadableAssistantReplyFromItems", () => {
  const base = {
    threadId: "t1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    parentItemId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:00.000Z",
  } as const;
  const assistant = (
    ordinal: number,
    text: string,
    extra: {
      runId?: string | null;
      phase?: "commentary" | "final_answer";
      delivery?: "async";
      streaming?: boolean;
    } = {},
  ) =>
    ({
      ...base,
      id: `item-${ordinal}`,
      runId: extra.runId === undefined ? "run-1" : extra.runId,
      ordinal,
      type: "assistant_message",
      status: extra.streaming ? "running" : "completed",
      messageId: `msg-${ordinal}`,
      text,
      streaming: Boolean(extra.streaming),
      ...(extra.phase ? { phase: extra.phase } : {}),
      ...(extra.delivery ? { delivery: extra.delivery } : {}),
    }) as unknown as Parameters<typeof latestReadableAssistantReplyFromItems>[0][number];
  const user = (ordinal: number, runId = "run-1") =>
    ({
      ...base,
      id: `item-${ordinal}`,
      runId,
      ordinal,
      type: "user_message",
      status: "completed",
      messageId: `msg-${ordinal}`,
      text: "steer",
    }) as unknown as Parameters<typeof latestReadableAssistantReplyFromItems>[0][number];
  const tool = (ordinal: number, toolName: string, runId = "run-1") =>
    ({
      ...base,
      id: `item-${ordinal}`,
      runId,
      ordinal,
      type: "dynamic_tool",
      status: "completed",
      toolName,
      title: toolName,
    }) as unknown as Parameters<typeof latestReadableAssistantReplyFromItems>[0][number];

  // Two consecutive final replies in the same run (e.g. background task woke the turn).
  expect(
    latestReadableAssistantReplyFromItems([
      assistant(1, "Let me check the files."),
      tool(2, "read_file"),
      assistant(3, "Merged and pushed. Staging now.", { phase: "final_answer" }),
      assistant(4, "\n\nStaged the macOS desktop update."),
    ]),
  ).toEqual({
    messageId: "msg-4",
    text: "Merged and pushed. Staging now.\n\n\n\nStaged the macOS desktop update.",
  });

  // Substantive answer followed by housekeeping tool and short sign-off.
  const substantive = "Detailed summary of all changes made across the workspace. ".repeat(6);
  expect(
    latestReadableAssistantReplyFromItems([
      assistant(1, substantive),
      tool(2, "watch_pull_request"),
      assistant(3, "Watching the PR now."),
    ]),
  ).toEqual({
    messageId: "msg-3",
    text: `${substantive}\n\nWatching the PR now.`,
  });

  // Text sent with send_to_user is part of the visible reply.
  expect(
    latestReadableAssistantReplyFromItems([
      assistant(1, "Checking the sessions."),
      {
        ...tool(2, "mcp__t3-code__send_to_user"),
        output: { sentMessage: "## Session retro" },
      } as ReturnType<typeof tool>,
      tool(3, "PowerShell"),
      assistant(4, "The retro is marked as done."),
    ]),
  ).toEqual({
    messageId: "msg-4",
    text: "## Session retro\n\nThe retro is marked as done.",
  });

  // Never crosses a mid-run user steer.
  expect(
    latestReadableAssistantReplyFromItems([
      assistant(1, "First answer.", { phase: "final_answer" }),
      user(2),
      assistant(3, "Second answer."),
    ]),
  ).toEqual({
    messageId: "msg-3",
    text: "Second answer.",
  });

  // Prewarm mode returns null while the latest reply is still streaming.
  expect(
    latestReadableAssistantReplyFromItems(
      [
        assistant(1, "First answer.", { phase: "final_answer" }),
        assistant(2, "Still writ", { streaming: true }),
      ],
      { requireLatestMessageFinished: true },
    ),
  ).toBeNull();
});

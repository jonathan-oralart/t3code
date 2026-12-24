import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_SPEEDS,
  speechSynthesizedSpeed,
} from "@t3tools/contracts/readAloud";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  createReadAloudController,
  startReadAloudBackgroundPrewarm,
  type SpokenWord,
} from "./readAloud.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./state/shell.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

function deferred<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("shows the sentence being read until its words are timed, revealing a reading started once", async () => {
  const markdown = "One two. Three **four** five.\n\nNext.";
  let emit: ((word: SpokenWord | null) => void) | undefined;
  let playing = deferred<void>();
  const controller = createReadAloudController(async () => ({
    play: async () => playing.resolve(),
    pause: () => {},
    stop: () => {},
    finished: new Promise<void>(() => {}),
    words: (listener) => {
      emit = listener;
      return () => {};
    },
  }));
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  void controller.start("1", markdown, settings);
  // Shown while the speech is still being made.
  expect(controller.getHighlight()).toEqual({
    id: "1",
    reveal: true,
    block: {
      start: 0,
      end: "One two.".length,
      first: { text: "One", occurrence: 0 },
      last: { text: "two.", occurrence: 0 },
    },
    word: { start: 0, end: 0, cue: null },
  });
  await playing.promise;
  playing = deferred<void>();
  const run = controller.seek("1", markdown.indexOf("Three"));
  await playing.promise;
  const sentence = {
    block: {
      start: markdown.indexOf("Three"),
      end: markdown.indexOf("five.") + "five.".length,
      first: { text: "Three", occurrence: 0 },
      last: { text: "five.", occurrence: 0 },
    },
    word: { start: markdown.indexOf("Three"), end: markdown.indexOf("Three"), cue: null },
  };
  // A move within the reading is not brought into view.
  expect(controller.getHighlight()).toEqual({ id: "1", ...sentence });
  emit?.({ start: 6, end: 10 });
  expect(controller.getHighlight()?.word.cue).toEqual({ text: "four", occurrence: 0 });
  emit?.(null);
  expect(controller.getHighlight()?.block.first).toEqual({ text: "Three", occurrence: 0 });
  controller.stop();
  await run;
});

it("prewarms the exact text a Gemini reading sends first, once a while per reply and setting", async () => {
  const sent: string[] = [];
  const prewarmed = vi.fn(async (_text: string, _settings: unknown) => true);
  const controller = createReadAloudController(
    async (text) => {
      sent.push(text);
      return { play: async () => {}, pause: () => {}, stop: () => {}, finished: Promise.resolve() };
    },
    undefined,
    // Formulas are read as words, so the prewarmed text must include them too.
    () => (tex: string) => (tex === "x^2" ? "x squared" : undefined),
    {},
    prewarmed,
  );
  const settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "google" as const,
    environmentId: EnvironmentId.make("environment-1"),
  };
  const markdown =
    "## Result\n\nThe answer is $x^2$, *really*.\n\n```ts\nconst x = 1;\n```\n\nDone.";
  await controller.prewarm(markdown, settings);
  await controller.prewarm(markdown, settings);
  await controller.start("1", markdown, settings);
  expect(prewarmed).toHaveBeenCalledTimes(1);
  expect(prewarmed).toHaveBeenCalledWith(sent[0], settings);
  expect(sent[0]).toContain("x squared");
  // Other providers keep no speech to prewarm.
  await controller.prewarm(markdown, { ...settings, provider: "xai" });
  await controller.prewarm("Another reply.", { ...settings, environmentId: null });
  expect(prewarmed).toHaveBeenCalledTimes(1);
  // A prewarm the environment could not take is sent again next time.
  prewarmed.mockResolvedValueOnce(false);
  await controller.prewarm("Another reply.", settings);
  await controller.prewarm("Another reply.", settings);
  await controller.prewarm("Another reply.", settings);
  expect(prewarmed).toHaveBeenCalledTimes(3);
});

it("rechecks a prewarmed reply after a while and stops calling it ready once it may be gone", async () => {
  vi.useFakeTimers();
  try {
    const prewarmed = vi.fn(async (_text: string, _settings: unknown) => true);
    const controller = createReadAloudController(
      async () => ({
        play: async () => {},
        pause: () => {},
        stop: () => {},
        finished: Promise.resolve(),
      }),
      undefined,
      undefined,
      {},
      prewarmed,
    );
    const settings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "google" as const,
      environmentId: EnvironmentId.make("environment-1"),
    };
    await controller.prewarm("Reply.", settings);
    expect(controller.getPrewarmStatus("Reply.", settings)).toBe("ready");

    vi.advanceTimersByTime(5 * 60_000);
    const recheck = controller.prewarm("Reply.", settings);
    // The recheck keeps the ready badge rather than flashing back to warming.
    expect(controller.getPrewarmStatus("Reply.", settings)).toBe("ready");
    await recheck;
    expect(prewarmed).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(59 * 60_000);
    expect(controller.getPrewarmStatus("Reply.", settings)).toBe("idle");
    await controller.prewarm("Reply.", settings);
    expect(prewarmed).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("prewarms a thread's reply when it finishes, not threads already finished when first seen", async () => {
  const environmentId = EnvironmentId.make("env");
  const shell = Atom.make<EnvironmentShellState>(EMPTY_SHELL_STATE);
  const registry = AtomRegistry.make();
  const latestReply = vi.fn(async (_: EnvironmentId, threadId: ThreadId) => `reply of ${threadId}`);
  const prewarm = vi.fn(async () => {});
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "google" as const, environmentId };
  const finished = (id: string, run: string, extra: Partial<OrchestrationV2ThreadShell> = {}) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    latestRunId: RunId.make(run),
    latestRunCompletedAt: DateTime.nowUnsafe(),
    ...extra,
  });
  const publish = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    registry.set(shell, {
      ...EMPTY_SHELL_STATE,
      status: "live",
      snapshot: Option.some({ ...v2ShellSnapshot, threads }),
    });
  const stop = startReadAloudBackgroundPrewarm({
    registry,
    environmentIdsAtom: Atom.make([environmentId]),
    shellStateAtom: () => shell,
    settings: () => settings,
    latestReply,
    prewarm,
  });

  publish([finished("a", "run-1")]);
  publish([
    finished("a", "run-2", { status: "running", activeRunId: RunId.make("run-2") }),
    finished("sub", "run-1", {
      lineage: {
        rootThreadId: ThreadId.make("a"),
        parentThreadId: ThreadId.make("a"),
        relationshipToParent: "subagent",
      },
    }),
  ]);
  publish([
    finished("a", "run-2"),
    finished("b", "run-1"),
    finished("side", "run-1", {
      lineage: {
        rootThreadId: ThreadId.make("a"),
        parentThreadId: ThreadId.make("a"),
        relationshipToParent: null,
        sideChat: true,
      },
    }),
  ]);
  await Promise.all(latestReply.mock.results.map((result) => result.value));
  await Promise.resolve();
  expect(prewarm).toHaveBeenCalledTimes(3);
  expect(prewarm).toHaveBeenCalledWith("reply of side", settings);
  expect(prewarm).toHaveBeenCalledWith("reply of a", settings);
  expect(prewarm).toHaveBeenCalledWith("reply of b", settings);

  const [a, b, side] = registry.get(shell).snapshot.pipe(Option.getOrThrow).threads;
  publish([{ ...a!, title: "Renamed" }, b!, side!]);
  await Promise.resolve();
  expect(latestReply).toHaveBeenCalledTimes(3);
  stop();
});

it("steps backward and forward by line/sentence using in-chunk seek or restart", async () => {
  const markdown = "First line.\n\nSecond line.\n\nThird line.";
  const started = deferred<void>();
  const finished = deferred<void>();
  const sought: number[] = [];
  let emitWord = null as ((word: SpokenWord | null) => void) | null;
  const controller = createReadAloudController(async () => ({
    play: async () => {
      started.resolve();
    },
    pause: () => {},
    stop: () => finished.resolve(),
    finished: finished.promise,
    words: (listener) => {
      emitWord = listener;
      return () => {
        emitWord = null;
      };
    },
    seek: (at) => {
      sought.push(at);
      return true;
    },
  }));
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "google" as const };
  const run = controller.start("m1", markdown, settings);
  await started.promise;
  try {
    const secondStart = "First line.\n".length;
    const thirdStart = "First line.\nSecond line.\n".length;
    emitWord?.({ start: secondStart + 6, end: secondStart + 10 });
    await controller.step(1);
    await controller.step(-1);
    await controller.step(-1);
    expect(sought).toEqual([thirdStart, secondStart, 0]);
  } finally {
    controller.stop();
    await run;
  }
});

it("offers speeds from 1x up to 3x and caps provider-synthesized speed at maxProviderSpeed", () => {
  expect(READ_ALOUD_SPEEDS[0]).toBe(1);
  expect(READ_ALOUD_SPEEDS.at(-1)).toBe(3);
  const capped = {
    ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
    speedAppliedByProvider: true,
    maxProviderSpeed: 1.5,
  };
  expect(speechSynthesizedSpeed(capped, "grok-tts", 3)).toBe(1.5);
  expect(speechSynthesizedSpeed(capped, "grok-tts", 1.25)).toBe(1.25);
  expect(
    speechSynthesizedSpeed(
      { ...EMPTY_SPEECH_SYNTHESIS_CATALOG, speedAppliedByProvider: true },
      "kokoro",
      3,
    ),
  ).toBe(3);
  expect(speechSynthesizedSpeed(EMPTY_SPEECH_SYNTHESIS_CATALOG, "gemini", 3)).toBe(1);
});

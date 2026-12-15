import { it } from "@effect/vitest";
import { EMPTY_SPEECH_SYNTHESIS_CATALOG } from "@t3tools/contracts";
import { describe, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";

const RATE = 24_000;
const ENCODER_DELAY = 1105 / RATE;
const silence = (seconds: number) => new Int16Array(Math.round(seconds * RATE));

const setup = (options: {
  readonly installed: boolean;
  readonly aligned?: ReadonlyArray<ReadonlyArray<readonly [string, number, number]> | Error>;
}) => {
  const responses = [...(options.aligned ?? [])];
  const align = vi.fn(
    (_request: Parameters<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]["align"]>[0]) =>
      Effect.suspend(() => {
        const response = responses.shift() ?? [];
        if (response instanceof Error) return Effect.die(response);
        return Effect.succeed(
          response.map(([word, startSeconds, endSeconds]) => ({ word, startSeconds, endSeconds })),
        );
      }),
  );
  const layer = SpeechAligner.layer.pipe(
    Layer.provide(
      Layer.succeed(
        LocalSpeechSynthesis.LocalSpeechSynthesis,
        LocalSpeechSynthesis.LocalSpeechSynthesis.of({
          catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          cancel: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          prepare: () => Effect.void,
          link: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          remove: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          stream: () => Stream.empty,
          wordTiming: Effect.succeed({
            state: options.installed ? "installed" : "downloadable",
            size: 205_171_744,
          }),
          align,
        }),
      ),
    ),
  );
  return { align, layer };
};

const spoken = (text: string, words: ReadonlyArray<{ start: number; end: number }>) =>
  words.map((word) => text.slice(word.start, word.end));

describe("alignerSpelling", () => {
  it("spells words in the aligner's ASCII alphabet", () => {
    expect(SpeechAligner.alignerSpelling("Café,")).toBe("cafe");
    expect(SpeechAligner.alignerSpelling("Straße")).toBe("strasse");
    expect(SpeechAligner.alignerSpelling("don't")).toBe("don't");
    expect(SpeechAligner.alignerSpelling("ThreadList.tsx")).toBe("threadlisttsx");
    expect(SpeechAligner.alignerSpelling("25")).toBe("");
    expect(SpeechAligner.alignerSpelling("設定")).toBeUndefined();
    expect(SpeechAligner.alignerSpelling("привет")).toBeUndefined();
  });
});

it.effect("aligns each stretch once its audio is complete and spreads what it cannot spell", () => {
  const fake = setup({
    installed: true,
    aligned: [
      [
        ["alpha", 0.3, 0.6],
        ["beta", 0.7, 1],
        ["twenty", 1.1, 1.3],
        ["five", 1.35, 1.55],
        ["gamma", 1.6, 2],
      ],
      [["delta", 0.9, 1.3]],
    ],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha beta 25 gamma.\n設定 delta.";
    const session = (yield* aligner.session(text, "en-US"))!;
    const first = { start: 0, end: 20 };
    const second = { start: 21, end: 30 };
    expect(
      yield* session.push({ pcm: silence(1), rate: RATE, startSeconds: 0, span: first }),
    ).toEqual([]);
    expect(
      yield* session.push({ pcm: silence(1.5), rate: RATE, startSeconds: 1, span: first }),
    ).toEqual([]);
    // The second stretch's audio arriving completes the first.
    const words = yield* session.push({
      pcm: silence(2),
      rate: RATE,
      startSeconds: 3,
      span: second,
    });
    expect(fake.align).toHaveBeenCalledTimes(1);
    const request = fake.align.mock.calls[0]![0];
    expect(request.text).toBe("alpha beta twenty five gamma");
    expect(request.language).toBe("en");
    expect(request.options).toEqual({
      text_normalization: "pre_romanized",
      star_frequency: "segment",
    });
    expect(request.audio.samples.length).toBe(2.5 * RATE);
    expect(spoken(text, words)).toEqual(["Alpha", "beta", "25", "gamma."]);
    expect(words[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.3, 6);
    expect(words[3]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1.6, 6);
    // "25" spans from its first spelled word ("twenty") to its last ("five").
    expect(words[2]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1.1, 6);
    expect(words[2]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 1.55, 6);

    const rest = yield* session.finish;
    expect(fake.align.mock.calls[1]![0].text).toBe("delta");
    expect(spoken(text, rest)).toEqual(["設定", "delta."]);
    expect(rest[0]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY, 6);
    expect(rest[1]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY + 0.9, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("keeps addresses in the alignment transcript after the last ordinary word", () => {
  const transcript =
    "local sql server one two seven dot zero dot zero dot one colon one four three three three localhost colon one four three three";
  const fake = setup({
    installed: true,
    aligned: [transcript.split(" ").map((word, i) => [word, i / 10, (i + 1) / 10] as const)],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "local SQL Server (127.0.0.1:14333 → localhost:1433).";
    const session = (yield* aligner.session(text, "auto"))!;
    yield* session.push({
      pcm: silence(2.4),
      rate: RATE,
      startSeconds: 0,
      span: { start: 0, end: text.length },
    });
    const words = yield* session.finish;
    expect(fake.align.mock.calls[0]![0].text).toBe(transcript);
    expect(spoken(text, words).slice(-3)).toEqual(["(127.0.0.1:14333", "→", "localhost:1433)."]);
    expect(words[3]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.3, 6);
    expect(words[3]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 1.8, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("spells numeric ranges, deploy ids, and units for English alignment", () => {
  const fake = setup({
    installed: true,
    aligned: [
      [
        ["eighty", 0.1, 0.25],
        ["nine", 0.26, 0.4],
        ["ninety", 0.5, 0.65],
        ["four", 0.66, 0.8],
        ["seconds", 0.85, 1.1],
        ["deploys", 1.2, 1.5],
        ["eight", 1.6, 1.8],
        ["five", 2.0, 2.2],
      ],
    ],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "89–94 s (deploys #8, #5)";
    const session = (yield* aligner.session(text, "auto"))!;
    yield* session.push({
      pcm: silence(2.5),
      rate: RATE,
      startSeconds: 0,
      span: { start: 0, end: text.length },
    });
    const words = yield* session.finish;
    expect(fake.align.mock.calls[0]![0].text).toBe(
      "eighty nine ninety four seconds deploys eight five",
    );
    expect(spoken(text, words)).toEqual(["89–94", "s", "(deploys", "#8,", "#5)"]);
    expect(words[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.1, 6);
    expect(words[0]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 0.8, 6);
    expect(words[1]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.85, 6);
    expect(words[4]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 2.0, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect(
  "leaves mixed hashes untimed so they span the gap and spells number-word compounds",
  () => {
    const fake = setup({
      installed: true,
      aligned: [
        [
          ["committed", 0.2, 0.5],
          ["merged", 2.5, 2.8],
          ["fifteen", 3.0, 3.3],
          ["minute", 3.35, 3.7],
        ],
      ],
    });
    return Effect.gen(function* () {
      const aligner = yield* SpeechAligner.SpeechAligner;
      const text = "committed (1700759f), merged 15-minute";
      const session = (yield* aligner.session(text, "auto"))!;
      yield* session.push({
        pcm: silence(4),
        rate: RATE,
        startSeconds: 0,
        span: { start: 0, end: text.length },
      });
      const words = yield* session.finish;
      expect(fake.align.mock.calls[0]![0].text).toBe("committed merged fifteen minute");
      expect(spoken(text, words)).toEqual(["committed", "(1700759f),", "merged", "15-minute"]);
      expect(words[1]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.5, 6);
      expect(words[1]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 2.5, 6);
      expect(words[3]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 3.0, 6);
      expect(words[3]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 3.7, 6);
    }).pipe(Effect.provide(fake.layer));
  },
);

it.effect(
  "caps a stretched final aligned word so a trailing untimed token gets its own window",
  () => {
    const fake = setup({
      installed: true,
      aligned: [
        [
          ["twojaw", 0.2, 0.56],
          ["preprep", 0.64, 5.42],
        ],
      ],
    });
    return Effect.gen(function* () {
      const aligner = yield* SpeechAligner.SpeechAligner;
      const text = "two-jaw pre-prep (5bf42fa6b).";
      const session = (yield* aligner.session(text, "en"))!;
      yield* session.push({
        pcm: silence(5.44),
        rate: RATE,
        startSeconds: 0,
        span: { start: 0, end: text.length },
      });
      const words = yield* session.finish;
      expect(spoken(text, words)).toEqual(["two-jaw", "pre-prep", "(5bf42fa6b)."]);
      expect(words[1]!.endSeconds - words[1]!.startSeconds).toBeLessThan(0.8);
      expect(words[2]!.startSeconds).toBeCloseTo(words[1]!.endSeconds, 6);
      expect(words[2]!.endSeconds - words[2]!.startSeconds).toBeGreaterThan(3.5);
    }).pipe(Effect.provide(fake.layer));
  },
);

it.effect("estimates a stretch's words when alignment fails", () => {
  const fake = setup({
    installed: true,
    aligned: [new Error("worker exited"), [["beta", 0.2, 0.5]]],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha.\nBeta.";
    const session = (yield* aligner.session(text, "auto"))!;
    yield* session.push({
      pcm: silence(2),
      rate: RATE,
      startSeconds: 0,
      span: { start: 0, end: 6 },
    });
    const estimated = yield* session.push({
      pcm: silence(1),
      rate: RATE,
      startSeconds: 2,
      span: { start: 7, end: 12 },
    });
    expect(spoken(text, estimated)).toEqual(["Alpha."]);
    expect(estimated[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY, 6);
    expect(estimated[0]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 2, 6);
    const timed = yield* session.finish;
    expect(timed[0]!.startSeconds).toBeCloseTo(2 + ENCODER_DELAY + 0.2, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("has no session until the word timing model is installed", () => {
  const fake = setup({ installed: false });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    expect(yield* aligner.session("Alpha beta.", "en")).toBeUndefined();
    expect(fake.align).not.toHaveBeenCalled();
  }).pipe(Effect.provide(fake.layer));
});

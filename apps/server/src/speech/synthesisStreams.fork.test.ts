import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  SpeechSynthesisError,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";

const request: SpeechSynthesisRequest = {
  text: "Read this reply.",
  model: "",
  voice: "",
  speed: 1,
  language: "en",
};

const withSource = (
  source: Stream.Stream<CloudSpeech.SpeechSynthesisPart, SpeechSynthesisError>,
  aligner?: SpeechAligner.SpeechAligner["Service"],
) => {
  const localLayer = Layer.succeed(
    LocalSpeechSynthesis.LocalSpeechSynthesis,
    LocalSpeechSynthesis.LocalSpeechSynthesis.of({
      catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      cancel: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      prepare: () => Effect.void,
      link: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      remove: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      stream: () => Stream.empty,
      wordTiming: Effect.undefined,
      align: () => Effect.succeed([]),
    }),
  );
  return SpeechSynthesisStreams.layer.pipe(
    Layer.provide(
      Layer.succeed(
        CloudSpeech.CloudSpeech,
        CloudSpeech.CloudSpeech.of({
          synthesisModels: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          stream: () => source,
          prewarm: () => Effect.succeed(false),
          isCached: () => Effect.succeed(false),
          configured: () =>
            Effect.succeed({
              openai: false,
              xai: false,
              openrouter: false,
              elevenlabs: false,
            }),
          models: Effect.succeed([]),
          setKey: () => Effect.void,
          transcribe: () => Effect.succeed(""),
        }),
      ),
    ),
    Layer.provide(
      aligner
        ? Layer.succeed(SpeechAligner.SpeechAligner, SpeechAligner.SpeechAligner.of(aligner))
        : SpeechAligner.layer,
    ),
    Layer.provide(localLayer),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
};

const audio = (stream: Stream.Stream<Uint8Array> | undefined) =>
  Stream.runCollect(stream ?? Stream.die("expired")).pipe(
    Effect.map((chunks) => chunks.flatMap((chunk) => [...chunk])),
  );

const pcmBytes = (samples: ReadonlyArray<number>) => {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return [...bytes];
};

it.effect("streams raw PCM live on the MP3's clock, waiting for the first audio", () =>
  Effect.gen(function* () {
    const source = yield* Queue.unbounded<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | Cause.Done
    >();
    const frame = Uint8Array.from({ length: 208 }, (_, index) =>
      index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
    );
    const rate = 24_000;
    const delay = 1105;
    const span = { start: 0, end: request.text.length };
    yield* Effect.gen(function* () {
      const streams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
      yield* Queue.offerAll(source, [
        { pcm: Int16Array.of(1, -2, 3), rate, startSeconds: 0, span },
        frame,
      ]);
      const token = yield* streams.start("google", request);
      const opened = (yield* streams.readPcm(token))!;
      // The leading encoder delay is not played as silence; the clock starts after it.
      expect(opened).toMatchObject({
        rate,
        startSeconds: Math.round((delay / rate) * 1000) / 1000,
      });
      const live = yield* Effect.forkChild(audio(opened.stream));
      // The next piece's MP3 starts a tenth of a second in, after its own encoder delay.
      yield* Queue.offerAll(source, [
        { pcm: Int16Array.of(4, 5), rate, startSeconds: 0.1, span },
        frame,
      ]);
      yield* Queue.end(source);
      const gap = Array.from({ length: 2400 - 3 }, () => 0);
      expect(yield* Fiber.join(live)).toEqual(pcmBytes([1, -2, 3, ...gap, 4, 5]));
      // Reopened where the second piece plays, as a player that cannot seek it would.
      const at = (yield* streams.readPcm(token, 0.1 + delay / rate))!;
      expect(at.startSeconds).toBe(Math.round((0.1 + delay / rate) * 1000) / 1000);
      expect(yield* audio(at.stream)).toEqual(pcmBytes([4, 5]));
      expect(yield* streams.readPcm(token, 1)).toBeUndefined();
      // The MP3 is unchanged alongside it.
      expect(yield* audio(yield* streams.read(token))).toEqual([...frame, ...frame]);
    }).pipe(Effect.provide(withSource(Stream.fromQueue(source))));
  }),
);

it.effect("has no PCM for providers that send only MP3", () =>
  Effect.gen(function* () {
    const streams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
    const token = yield* streams.start("elevenlabs", request);
    expect(yield* streams.readPcm(token)).toBeUndefined();
    expect(yield* streams.readPcm("unknown")).toBeUndefined();
    expect(yield* audio(yield* streams.read(token))).toEqual([1]);
  }).pipe(Effect.provide(withSource(Stream.make(Uint8Array.of(1))))),
);

it.effect("cuts raw PCM picked up mid-sentence where its MP3 is cut", () =>
  Effect.gen(function* () {
    const source = yield* Queue.unbounded<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | Cause.Done
    >();
    const frame = Uint8Array.from({ length: 208 }, (_, index) =>
      index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
    );
    const rate = 44_100;
    const cut = 1152 / rate;
    // Four frames of PCM; "this" is timed in the third, so the MP3 is cut two frames in.
    const pcm = Int16Array.from({ length: 4 * 1152 }, (_, index) => Math.floor(index / 1152) + 1);
    const session = () =>
      Effect.succeed({
        push: () => Effect.succeed([]),
        finish: Effect.succeed([{ start: 5, end: 9, startSeconds: 2.5 * cut, endSeconds: 1 }]),
      });
    yield* Effect.gen(function* () {
      const streams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
      yield* Queue.offerAll(source, [
        { pcm, rate, startSeconds: 0, span: { start: 0, end: request.text.length } },
        frame,
        frame,
        frame,
        frame,
      ]);
      yield* Queue.end(source);
      const token = yield* streams.start("xai", { ...request, from: 5 });
      const opened = (yield* streams.readPcm(token))!;
      // Released from the sample at the cut, which plays at the released clock's start.
      expect(opened.startSeconds).toBe(0);
      const bytes = yield* audio(opened.stream);
      const released = pcm.subarray(2 * 1152 - 1105);
      expect(bytes).toEqual(pcmBytes([...released]));
    }).pipe(Effect.provide(withSource(Stream.fromQueue(source), { session })));
  }),
);

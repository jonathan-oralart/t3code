import {
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SpeechSynthesisError,
  type ServerSettingsError,
  type SpeechSynthesisDebugInfo,
  type SpeechSynthesisLevel,
  type SpeechSynthesisPieceDebug,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import {
  MP3_ENCODER_DELAY_SAMPLES,
  mp3Duration,
  mp3FrameAt,
  speechLevels,
} from "./synthesisTimings.ts";

// A started stream nobody opens is abandoned.
const UNREAD_GRACE: Duration.Input = "30 seconds";
// Players reconnect, such as Safari probing a byte range before the real request.
const RECONNECT_GRACE: Duration.Input = "5 seconds";
// Finished audio stays for players that re-request it after playing.
const FINISHED_RETENTION: Duration.Input = "2 minutes";
// Keep the last couple of finished jobs' debug snapshots longer so dumping a long reply still works.
const DEBUG_SNAPSHOT_RETENTION: Duration.Input = "15 minutes";
const MAX_RECENT_DEBUG_SNAPSHOTS = 2;
// A timings read answers by then even when nothing changed, so a lost client is not held.
const TIMINGS_WAIT: Duration.Input = "10 seconds";

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

function joined(chunks: ReadonlyArray<Uint8Array>) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// Raw PCM is mono signed 16-bit little-endian.
const PCM_BYTES_PER_SAMPLE = 2;

type Progress = {
  readonly count: number;
  readonly pcm: number;
  readonly words: number;
  readonly levels: number;
  readonly done: boolean;
  /** Every word is timed; can trail `done` while the last audio is aligned. */
  readonly timed: boolean;
};

type Job = {
  readonly provider: SpeechSynthesisProvider;
  readonly request: SpeechSynthesisRequest;
  readonly leadFrom: number;
  alignerState: SpeechSynthesisDebugInfo["alignerState"];
  readonly pieces: SpeechSynthesisPieceDebug[];
  readonly chunks: Uint8Array[];
  /**
   * The same speech as raw mono s16le PCM for players that skip MP3 decoding, laid on the MP3's
   * clock: sample `pcmOrigin + n` of the whole synthesis plays at `n / pcmRate` into the stream,
   * silence included where the MP3 has its encoder delay between pieces.
   */
  readonly pcm: Uint8Array[];
  pcmSamples: number;
  pcmRate?: number;
  pcmOrigin?: number;
  /** Where on the whole synthesis' clock the released audio starts, as `lead.cut`. */
  pcmCut: number;
  readonly words: SpeechSynthesisWord[];
  readonly levels: SpeechSynthesisLevel[];
  readonly duration: ReturnType<typeof mp3Duration>;
  readonly progress: SubscriptionRef.SubscriptionRef<Progress>;
  fiber?: Fiber.Fiber<void>;
  alignment?: Fiber.Fiber<void>;
  failed: boolean;
  readers: number;
  everRead: boolean;
  idle: number;
};

export interface SpeechSynthesisDebugSnapshot {
  readonly request: SpeechSynthesisRequest;
  readonly debug: SpeechSynthesisDebugInfo;
  readonly words: ReadonlyArray<SpeechSynthesisWord>;
  readonly mp3: Uint8Array;
  readonly pcm: Uint8Array | undefined;
  readonly pcmRate: number | undefined;
}

export class SpeechSynthesisStreams extends Context.Service<
  SpeechSynthesisStreams,
  {
    /** Resolves with a token once the first audio exists, so provider errors surface here. */
    readonly start: (
      provider: SpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<string, SpeechSynthesisError | ServerSettingsError>;
    /**
     * The audio from its start, or from the frame playing at `at` seconds, then live as it is
     * produced; `undefined` once expired or before that audio exists.
     */
    readonly read: (
      token: string,
      at?: number,
    ) => Effect.Effect<Stream.Stream<Uint8Array> | undefined>;
    /**
     * The audio as raw mono s16le PCM, from its start or the sample playing at `at` seconds, then
     * live; waits for the first audio, and is `undefined` when the provider makes no PCM.
     * `startSeconds` is where its first sample plays on the timings' clock.
     */
    readonly readPcm: (
      token: string,
      at?: number,
    ) => Effect.Effect<
      | {
          readonly stream: Stream.Stream<Uint8Array>;
          readonly rate: number;
          readonly startSeconds: number;
        }
      | undefined
    >;
    /**
     * Words after the first `after`, once there are any or synthesis ends; with `levelsAfter`,
     * levels after that many too, and new levels answer as well.
     */
    readonly timings: (
      token: string,
      after: number,
      levelsAfter?: number,
      includeDebug?: boolean,
    ) => Effect.Effect<SpeechSynthesisTimings>;
    /** Full audio + timing snapshot of an active or recently finished job for debug dumps. */
    readonly debugSnapshot: (
      token: string,
    ) => Effect.Effect<SpeechSynthesisDebugSnapshot | undefined>;
  }
>()("t3/speech/synthesisStreams/SpeechSynthesisStreams") {}

const make = Effect.gen(function* () {
  const cloud = yield* CloudSpeech.CloudSpeech;
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const aligner = yield* SpeechAligner.SpeechAligner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const jobs = new Map<string, Job>();
  const recentDebugSnapshots = new Map<string, SpeechSynthesisDebugSnapshot>();

  const buildDebugSnapshot = (job: Job): SpeechSynthesisDebugSnapshot => ({
    request: job.request,
    debug: buildDebugInfo(job),
    words: [...job.words],
    mp3: joined(job.chunks),
    pcm: job.pcm.length > 0 ? joined(job.pcm) : undefined,
    pcmRate: job.pcmRate,
  });

  const retainDebugSnapshot = Effect.fnUntraced(function* (token: string, job: Job) {
    if (job.chunks.length === 0) return;
    recentDebugSnapshots.delete(token);
    recentDebugSnapshots.set(token, buildDebugSnapshot(job));
    while (recentDebugSnapshots.size > MAX_RECENT_DEBUG_SNAPSHOTS) {
      const oldest = recentDebugSnapshots.keys().next().value;
      if (oldest === undefined) break;
      recentDebugSnapshots.delete(oldest);
    }
    yield* Effect.sleep(DEBUG_SNAPSHOT_RETENTION).pipe(
      Effect.andThen(
        Effect.sync(() => {
          recentDebugSnapshots.delete(token);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  // A later reader or idle period supersedes this one through `job.idle`.
  const expireWhenIdle = Effect.fnUntraced(function* (token: string, job: Job) {
    const generation = ++job.idle;
    const { done } = yield* SubscriptionRef.get(job.progress);
    yield* Effect.sleep(done ? FINISHED_RETENTION : job.everRead ? RECONNECT_GRACE : UNREAD_GRACE);
    if (job.idle !== generation || job.readers > 0) return;
    if (done && !job.failed) yield* retainDebugSnapshot(token, job);
    jobs.delete(token);
    if (job.fiber) yield* Fiber.interrupt(job.fiber);
    if (job.alignment) yield* Fiber.interrupt(job.alignment);
  });

  const start = Effect.fn("SpeechSynthesisStreams.start")(function* (
    provider: SpeechSynthesisProvider,
    request: SpeechSynthesisRequest,
  ) {
    const source: Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | ServerSettingsError
    > = provider === "local" ? local.stream(request) : cloud.stream(provider, request);
    const first = yield* Deferred.make<void, SpeechSynthesisError | ServerSettingsError>();
    const from =
      request.from !== undefined && request.from < request.text.length ? request.from : 0;
    const job: Job = {
      provider,
      request,
      leadFrom: from,
      alignerState: provider === "elevenlabs" ? "provider-native" : "unknown",
      pieces: [],
      chunks: [],
      pcm: [],
      pcmSamples: 0,
      pcmCut: 0,
      words: [],
      levels: [],
      duration: mp3Duration(),
      progress: yield* SubscriptionRef.make({
        count: 0,
        pcm: 0,
        words: 0,
        levels: 0,
        done: false,
        timed: false,
      }),
      failed: false,
      readers: 0,
      everRead: false,
      idle: 0,
    };
    const publishWords = (words: ReadonlyArray<SpeechSynthesisWord>) =>
      words.length
        ? Effect.sync(() => job.words.push(...words)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                words: job.words.length,
              })),
            ),
          )
        : Effect.void;
    const publishLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>) =>
      levels.length
        ? Effect.sync(() => job.levels.push(...levels)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                levels: job.levels.length,
              })),
            ),
          )
        : Effect.void;
    const publishChunk = (chunk: Uint8Array) =>
      Effect.sync(() => {
        job.chunks.push(chunk);
        job.duration.push(chunk);
      }).pipe(
        Effect.andThen(
          SubscriptionRef.update(job.progress, (progress) => ({
            ...progress,
            count: job.chunks.length,
          })),
        ),
        Effect.andThen(Deferred.succeed(first, undefined)),
      );
    // Each part goes where its MP3 plays it: after the encoder delay, past any earlier padding.
    const placePcm = (part: SpeechAligner.AlignmentAudio) => {
      const rate = (job.pcmRate ??= part.rate);
      if (part.rate !== rate) return false;
      // The released audio's first sample, past the stream's leading encoder delay.
      const origin = (job.pcmOrigin ??= Math.max(
        MP3_ENCODER_DELAY_SAMPLES,
        Math.round(job.pcmCut * rate),
      ));
      const at = Math.round(part.startSeconds * rate) + MP3_ENCODER_DELAY_SAMPLES;
      const written = origin + job.pcmSamples;
      const skip = Math.max(0, written - at);
      if (skip >= part.pcm.length) return false;
      const gap = Math.max(0, at - written);
      const samples = part.pcm.length - skip;
      const bytes = new Uint8Array((gap + samples) * PCM_BYTES_PER_SAMPLE);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < samples; index++)
        view.setInt16((gap + index) * PCM_BYTES_PER_SAMPLE, part.pcm[skip + index]!, true);
      job.pcm.push(bytes);
      job.pcmSamples += gap + samples;
      return true;
    };
    const publishPcm = (parts: ReadonlyArray<SpeechAligner.AlignmentAudio>) =>
      Effect.suspend(() => {
        let placed = false;
        for (const part of parts) placed = placePcm(part) || placed;
        return placed
          ? SubscriptionRef.update(job.progress, (progress) => ({
              ...progress,
              pcm: job.pcm.length,
            }))
          : Effect.void;
      });
    // Speech that starts at a word is made from its sentence's start for context. Its audio is
    // held until that word is timed, then released from the frame it starts in, with the
    // earlier words dropped and later ones shifted to the released audio's clock.
    const lead =
      from > 0
        ? {
            held: [] as Uint8Array[],
            words: [] as SpeechSynthesisWord[],
            levels: [] as SpeechSynthesisLevel[],
            pcm: [] as SpeechAligner.AlignmentAudio[],
            cut: -1,
            // The whole synthesis, lead-in included, which its PCM and timings are measured on.
            total: mp3Duration(),
          }
        : undefined;
    const shifted = (words: ReadonlyArray<SpeechSynthesisWord>, cut: number) =>
      words
        .filter((word) => word.end > from)
        .map((word) => ({
          ...word,
          startSeconds: round(Math.max(0, word.startSeconds - cut)),
          endSeconds: round(Math.max(0, word.endSeconds - cut)),
        }));
    const shiftedLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>, cut: number) =>
      levels
        .filter((level) => level.seconds >= cut)
        .map((level) => ({ ...level, seconds: round(level.seconds - cut) }));
    // `force` releases what is held once no more timings can come, from the start if need be.
    const release = (force: boolean) =>
      Effect.suspend(() => {
        if (!lead || lead.cut >= 0) return Effect.void;
        const target = lead.words.find((word) => word.end > from)?.startSeconds;
        if (target === undefined && !force) return Effect.void;
        const bytes = joined(lead.held);
        const frame =
          (target === undefined ? undefined : mp3FrameAt(bytes, target)) ??
          (force ? { offset: 0, seconds: 0 } : undefined);
        if (!frame) return Effect.void;
        lead.cut = frame.seconds;
        job.pcmCut = frame.seconds;
        const words = shifted(lead.words, frame.seconds);
        const levels = shiftedLevels(lead.levels, frame.seconds);
        const pcm = lead.pcm;
        lead.held = [];
        lead.words = [];
        lead.levels = [];
        lead.pcm = [];
        const audio = bytes.subarray(frame.offset);
        // PCM first, so a PCM reader that sees MP3 knows the provider has made its PCM.
        return publishPcm(pcm).pipe(
          Effect.andThen(audio.length ? publishChunk(audio) : Effect.void),
          Effect.andThen(publishWords(words)),
          Effect.andThen(publishLevels(levels)),
        );
      });
    const addWords = (words: ReadonlyArray<SpeechSynthesisWord>) => {
      if (!lead) return publishWords(words);
      if (lead.cut >= 0) return publishWords(shifted(words, lead.cut));
      lead.words.push(...words);
      return release(false);
    };
    // Loudness is measured on the PCM, which is what the MP3 holds after its encoder delay.
    const addLevels = (audio: SpeechAligner.AlignmentAudio) => {
      const levels = speechLevels(
        audio.pcm,
        audio.rate,
        audio.startSeconds + MP3_ENCODER_DELAY_SAMPLES / audio.rate,
      );
      if (!lead) return publishLevels(levels);
      if (lead.cut >= 0) return publishLevels(shiftedLevels(levels, lead.cut));
      lead.levels.push(...levels);
      return Effect.void;
    };
    const addPcm = (part: SpeechAligner.AlignmentAudio) => {
      if (!lead || lead.cut >= 0) return publishPcm([part]);
      lead.pcm.push(part);
      return Effect.void;
    };
    const addChunk = (chunk: Uint8Array) => {
      if (!lead) return publishChunk(chunk);
      lead.total.push(chunk);
      if (lead.cut >= 0) return publishChunk(chunk);
      lead.held.push(chunk);
      return release(false);
    };
    // Audio that comes without word timings is timed from its PCM, off the audio's own path.
    const pcm = yield* Queue.unbounded<SpeechAligner.AlignmentAudio | "flush", Cause.Done>();
    job.alignment = yield* Effect.gen(function* () {
      // Opened on the first PCM, so providers with their own timings never load a model.
      const opened: { session?: SpeechAligner.AlignmentSession | undefined } = {};
      yield* Stream.fromQueue(pcm).pipe(
        Stream.runForEach((part) =>
          Effect.gen(function* () {
            if (part === "flush") {
              if (opened.session && !job.failed) {
                yield* addWords(yield* opened.session.finish);
                const latest = opened.session.pieces?.();
                if (latest) {
                  job.pieces.length = 0;
                  job.pieces.push(...latest);
                }
              }
              return;
            }
            if (!("session" in opened)) {
              opened.session = yield* aligner.session(request.text, request.language);
              job.alignerState = opened.session ? "installed" : "not-installed";
              // Without a timing model the word is never timed; play from the lead-in instead.
              if (!opened.session) yield* release(true);
            }
            if (opened.session) {
              yield* addWords(yield* opened.session.push(part));
              const latest = opened.session.pieces?.();
              if (latest) {
                job.pieces.length = 0;
                job.pieces.push(...latest);
              }
            }
          }),
        ),
      );
      if (opened.session && !job.failed) {
        yield* addWords(yield* opened.session.finish);
        const latest = opened.session.pieces?.();
        if (latest) {
          job.pieces.length = 0;
          job.pieces.push(...latest);
        }
      }
      yield* release(true);
    }).pipe(
      Effect.ensuring(
        SubscriptionRef.update(job.progress, (progress) => ({ ...progress, timed: true })),
      ),
      Effect.forkIn(scope),
    );
    job.fiber = yield* source.pipe(
      Stream.runForEach((part) => {
        if (part instanceof Uint8Array) return addChunk(part);
        if ("alignFlush" in part) return Queue.offer(pcm, "flush");
        if ("pcm" in part)
          return addPcm(part).pipe(
            Effect.andThen(addLevels(part)),
            Effect.andThen(Queue.offer(pcm, part)),
          );
        return addWords(part.words);
      }),
      Effect.onExit((exit) => {
        job.failed = Exit.isFailure(exit);
        Queue.endUnsafe(pcm);
        const alignment = job.alignment;
        // Held audio is released by the alignment once it has timed the last of it.
        return (lead && alignment ? Fiber.await(alignment) : Effect.void).pipe(
          Effect.andThen(release(true)),
          Effect.andThen(
            SubscriptionRef.update(job.progress, (progress) => ({
              ...progress,
              count: job.chunks.length,
              done: true,
            })).pipe(
              Effect.andThen(
                Exit.isFailure(exit)
                  ? Deferred.failCause(first, exit.cause)
                  : job.chunks.length
                    ? Effect.void
                    : Effect.sync(() => {
                        job.failed = true;
                      }).pipe(
                        Effect.andThen(
                          Effect.logWarning("Speech synthesis produced no audio.", { provider }),
                        ),
                        Effect.andThen(
                          Deferred.fail(
                            first,
                            new SpeechSynthesisError({ provider, reason: "unavailable" }),
                          ),
                        ),
                      ),
              ),
            ),
          ),
        );
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const synthesis = job.fiber;
    // Wait for the first chunk before returning a token so provider errors (e.g. 429 rate limits)
    // surface cleanly; prewarmed Gemini plays resolve this in <1 ms from RAM.
    yield* Deferred.await(first).pipe(Effect.onInterrupt(() => Fiber.interrupt(synthesis)));
    const token = yield* random.uuidV4();
    jobs.set(token, job);
    yield* expireWhenIdle(token, job).pipe(Effect.forkIn(scope));
    return token;
  });

  // Streams `chunks` after the first `served`, live until synthesis ends, holding the job open.
  const follow = (
    token: string,
    job: Job,
    chunks: ReadonlyArray<Uint8Array>,
    count: (progress: Progress) => number,
    served: number,
    head: Stream.Stream<Uint8Array>,
  ) => {
    const tracked = Effect.acquireRelease(
      Effect.sync(() => {
        job.readers++;
        job.everRead = true;
        job.idle++;
      }),
      () =>
        Effect.suspend(() =>
          --job.readers === 0
            ? expireWhenIdle(token, job).pipe(Effect.forkIn(scope), Effect.asVoid)
            : Effect.void,
        ),
    );
    return Stream.unwrap(
      tracked.pipe(
        Effect.as(
          SubscriptionRef.changes(job.progress).pipe(
            Stream.takeUntil((progress) => progress.done),
            Stream.mapAccum(
              () => served,
              (sent, progress) => [count(progress), chunks.slice(sent, count(progress))],
            ),
            // A cut-off stream must fail the player rather than end as if complete.
            Stream.concat(
              Stream.suspend(() =>
                job.failed ? Stream.die(new Error("Speech synthesis failed.")) : Stream.empty,
              ),
            ),
            (live) => Stream.concat(head, live),
          ),
        ),
      ),
    );
  };

  const read = (token: string, at?: number) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      if (!job) return undefined;
      // Players that cannot seek a stream of unknown length open it again where they want to be.
      const served = at === undefined ? 0 : job.chunks.length;
      let head: Stream.Stream<Uint8Array> = Stream.empty;
      if (at !== undefined) {
        const bytes = joined(job.chunks);
        const frame = mp3FrameAt(bytes, at);
        if (!frame) return undefined;
        head = Stream.make(bytes.subarray(frame.offset));
      }
      return follow(token, job, job.chunks, (progress) => progress.count, served, head);
    });

  const readPcm = Effect.fnUntraced(function* (token: string, at?: number) {
    const job = jobs.get(token);
    if (!job) return undefined;
    // Providers emit a chunk's PCM before its MP3, so MP3 without PCM means there is none.
    yield* SubscriptionRef.changes(job.progress).pipe(
      Stream.filter((progress) => progress.pcm > 0 || progress.count > 0 || progress.done),
      Stream.runHead,
    );
    const rate = job.pcmRate;
    const origin = job.pcmOrigin;
    if (rate === undefined || origin === undefined || job.pcm.length === 0) return undefined;
    const start = origin / rate - job.pcmCut;
    const served = at === undefined ? 0 : job.pcm.length;
    let head: Stream.Stream<Uint8Array> = Stream.empty;
    let sample = 0;
    if (at !== undefined) {
      sample = Math.max(0, Math.round((at - start) * rate));
      if (sample >= job.pcmSamples) return undefined;
      head = Stream.make(joined(job.pcm).subarray(sample * PCM_BYTES_PER_SAMPLE));
    }
    return {
      stream: follow(token, job, job.pcm, (progress) => progress.pcm, served, head),
      rate,
      startSeconds: round(start + sample / rate),
    };
  });

  const buildDebugInfo = (job: Job): SpeechSynthesisDebugInfo => ({
    provider: job.provider,
    model: job.request.model,
    voice: job.request.voice,
    language: job.request.language,
    alignerState: job.alignerState,
    totalTextLength: job.request.text.length,
    leadFrom: job.leadFrom,
    leadCutSeconds: round(job.pcmCut),
    ...(job.pcmRate === undefined ? {} : { pcmRate: job.pcmRate }),
    pcmDurationSeconds: job.pcmRate && job.pcmRate > 0 ? round(job.pcmSamples / job.pcmRate) : 0,
    mp3DurationSeconds: round(job.duration.seconds),
    pieces: [...job.pieces],
  });

  const timings = Effect.fn("SpeechSynthesisStreams.timings")(function* (
    token: string,
    after: number,
    levelsAfter?: number,
    includeDebug?: boolean,
  ) {
    const job = jobs.get(token);
    if (!job) return { words: [], done: true };
    yield* SubscriptionRef.changes(job.progress).pipe(
      Stream.filter(
        (progress) =>
          progress.timed ||
          progress.words > after ||
          (levelsAfter !== undefined && progress.levels > levelsAfter),
      ),
      Stream.runHead,
      Effect.timeoutOption(TIMINGS_WAIT),
    );
    const { timed } = yield* SubscriptionRef.get(job.progress);
    return {
      words: job.words.slice(after),
      ...(levelsAfter === undefined ? {} : { levels: job.levels.slice(levelsAfter) }),
      done: timed,
      ...(timed && !job.failed ? { durationSeconds: job.duration.seconds } : {}),
      ...(includeDebug ? { debug: buildDebugInfo(job) } : {}),
    };
  });

  const debugSnapshot = (token: string) =>
    Effect.sync((): SpeechSynthesisDebugSnapshot | undefined => {
      const job = jobs.get(token);
      if (job) return buildDebugSnapshot(job);
      return recentDebugSnapshots.get(token);
    });

  return SpeechSynthesisStreams.of({ start, read, readPcm, timings, debugSnapshot });
});

export const layer = Layer.effect(SpeechSynthesisStreams, make);

export const speechSynthesisAudioRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const streams = yield* SpeechSynthesisStreams;
    return HttpRouter.add(
      "GET",
      SPEECH_SYNTHESIS_AUDIO_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const token = Option.flatMapNullishOr(url, (value) => value.searchParams.get("token"));
        // `at`, in seconds, starts the audio there for players that cannot seek it.
        const at = Option.flatMapNullishOr(url, (value) => value.searchParams.get("at")).pipe(
          Option.map(Number),
          Option.filter((seconds) => Number.isFinite(seconds) && seconds >= 0),
          Option.getOrUndefined,
        );
        // `format=pcm` serves raw s16le for players that skip MP3 decoding and its pre-roll.
        const format = Option.flatMapNullishOr(url, (value) => value.searchParams.get("format"));
        if (Option.isSome(format) && format.value !== "pcm" && format.value !== "mp3")
          return HttpServerResponse.empty({ status: 415 });
        if (Option.isSome(format) && format.value === "pcm") {
          const pcm = Option.isSome(token) ? yield* streams.readPcm(token.value, at) : undefined;
          // Also when the provider makes only MP3, so the player falls back to it.
          if (!pcm) return HttpServerResponse.empty({ status: 404 });
          return HttpServerResponse.stream(pcm.stream, {
            contentType: `audio/pcm;rate=${pcm.rate};channels=1`,
            headers: {
              "cache-control": "no-store, no-transform",
              "x-audio-sample-rate": String(pcm.rate),
              "x-audio-channels": "1",
              "x-audio-start-seconds": String(pcm.startSeconds),
            },
          });
        }
        const audio = Option.isSome(token) ? yield* streams.read(token.value, at) : undefined;
        if (!audio) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.stream(audio, {
          contentType: "audio/mpeg",
          // no-transform keeps compression and proxies from buffering the live stream.
          headers: { "cache-control": "no-store, no-transform" },
        });
      }),
    );
  }),
);

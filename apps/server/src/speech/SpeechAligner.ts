import type { SpeechSynthesisPieceDebug, SpeechSynthesisWord } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import type { SpeechSpan } from "./localSynthesisWorker.ts";
import { MP3_ENCODER_DELAY_SAMPLES } from "./synthesisTimings.ts";
import { estimateWords, textWords } from "./wordAlignment.ts";

// A star before every word lets the alignment pass over speech the text does not spell, such as
// "twenty five" for "25". The text is given already romanized, as ASCII letters.
const ALIGNMENT_OPTIONS = { text_normalization: "pre_romanized", star_frequency: "segment" };
// Latin letters the aligner's alphabet writes as other letters; the rest only lose their marks.
const LATIN_SPELLINGS: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  đ: "d",
  ð: "d",
  þ: "th",
  ł: "l",
  ı: "i",
  ŋ: "ng",
  ħ: "h",
};

/** Mono 16-bit PCM at `rate`, starting `startSeconds` into the reply's MP3, speaking `span`. */
export type AlignmentAudio = {
  readonly pcm: Int16Array;
  readonly rate: number;
  readonly startSeconds: number;
  readonly span: SpeechSpan;
};

/** Times one reply's words from its audio, a stretch of text at a time as the audio arrives. */
export type AlignmentSession = {
  /** Returns the words of the stretch before `audio`'s, once its audio is complete. */
  readonly push: (audio: AlignmentAudio) => Effect.Effect<ReadonlyArray<SpeechSynthesisWord>>;
  /** Times the words of the last stretch. */
  readonly finish: Effect.Effect<ReadonlyArray<SpeechSynthesisWord>>;
  /** Diagnostic summary of every aligned piece so far. */
  readonly pieces?: () => ReadonlyArray<SpeechSynthesisPieceDebug>;
};

export class SpeechAligner extends Context.Service<
  SpeechAligner,
  {
    /** `undefined` until the word timing model is installed. */
    readonly session: (
      text: string,
      language: string,
    ) => Effect.Effect<AlignmentSession | undefined>;
  }
>()("t3/speech/SpeechAligner") {}

/**
 * A word as the aligner spells it: lowercase ASCII letters and apostrophes, or undefined when it
 * has letters outside the Latin script. Digits and symbols drop out, which can leave nothing.
 */
export function alignerSpelling(word: string) {
  let spelled = "";
  for (const character of word.toLowerCase().normalize("NFKD")) {
    if (/[a-z']/.test(character)) spelled += character;
    else if (LATIN_SPELLINGS[character]) spelled += LATIN_SPELLINGS[character];
    else if (/\p{M}/u.test(character)) continue;
    else if (/\p{L}/u.test(character)) return undefined;
  }
  return spelled;
}

/**
 * The words of `text` in `span`, timed from `aligned`: the aligner's times for the words it
 * spelled, given in order, and the rest spread between their timed neighbors.
 */
function timeSpanWords(
  text: string,
  span: SpeechSpan,
  spelled: ReadonlyArray<boolean>,
  aligned: ReadonlyArray<{ readonly startSeconds: number; readonly endSeconds: number }>,
  audio: { readonly startSeconds: number; readonly endSeconds: number },
): SpeechSynthesisWord[] {
  const words = textWords(text).filter((word) => word.start >= span.start && word.end <= span.end);
  const out: SpeechSynthesisWord[] = [];
  let next = 0;
  let untimed: Array<{ readonly start: number; readonly end: number }> = [];
  let previousEnd = audio.startSeconds;
  const spread = (until: number) => {
    if (untimed.length) out.push(...estimateWords(text, untimed, previousEnd, until));
    untimed = [];
  };
  words.forEach((word, index) => {
    const timed = spelled[index] ? aligned[next++] : undefined;
    if (!timed) {
      untimed.push(word);
      return;
    }
    const startSeconds = audio.startSeconds + timed.startSeconds;
    spread(startSeconds);
    const endSeconds = audio.startSeconds + timed.endSeconds;
    out.push({ ...word, startSeconds, endSeconds });
    previousEnd = endSeconds;
  });
  spread(audio.endSeconds);
  return out;
}

const make = Effect.gen(function* () {
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;

  const session = Effect.fn("SpeechAligner.session")(function* (text: string, language: string) {
    if ((yield* local.wordTiming)?.state !== "installed") return undefined;
    const code = language.toLowerCase().split("-")[0]!;
    // The romanized text carries no language of its own; the code is only recorded.
    const alignmentLanguage = code === "auto" ? "und" : code;
    let pending: AlignmentAudio[] = [];
    let pieceIndex = 0;
    const pieceSummaries: SpeechSynthesisPieceDebug[] = [];

    const alignSpan = Effect.fnUntraced(function* (parts: ReadonlyArray<AlignmentAudio>) {
      const [first] = parts;
      if (!first) return [];
      const index = pieceIndex++;
      const span = first.span;
      const rate = first.rate;
      const length = parts.reduce((total, part) => total + part.pcm.length, 0);
      const samples = new Float32Array(length);
      let offset = 0;
      for (const part of parts) {
        for (let sampleIndex = 0; sampleIndex < part.pcm.length; sampleIndex++)
          samples[offset + sampleIndex] = part.pcm[sampleIndex]! / 0x8000;
        offset += part.pcm.length;
      }
      const pcmDurationSeconds = Math.round((length / rate) * 1000) / 1000;
      const startSeconds = first.startSeconds + MP3_ENCODER_DELAY_SAMPLES / rate;
      const bounds = { startSeconds, endSeconds: startSeconds + length / rate };
      const words = textWords(text).filter(
        (word) => word.start >= span.start && word.end <= span.end,
      );
      const spellings = words.map((word) => alignerSpelling(text.slice(word.start, word.end)));
      const spelled = spellings.map((spelling) => !!spelling);
      const expectedWords = spelled.filter(Boolean).length;
      const transcript = spellings.filter((spelling) => !!spelling).join(" ");
      let alignFailed = false;
      const startedAt = yield* Clock.currentTimeMillis;
      const aligned = transcript
        ? yield* local
            .align({
              audio: { samples, sampleRate: rate, channels: 1 },
              text: transcript,
              language: alignmentLanguage,
              options: ALIGNMENT_OPTIONS,
            })
            .pipe(
              Effect.catchCause((cause) => {
                alignFailed = true;
                return Effect.logWarning("Word timing failed.", cause).pipe(Effect.as([]));
              }),
            )
        : [];
      const alignMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
      // Without a time for every word it spelled, the words are spread over the audio instead.
      const complete = !alignFailed && Boolean(transcript) && aligned.length === expectedWords;
      const mode: SpeechSynthesisPieceDebug["mode"] = alignFailed
        ? "fallback-error"
        : !transcript
          ? "fallback-unspelled"
          : complete
            ? "aligned"
            : "fallback-incomplete";
      if (mode === "fallback-incomplete") {
        yield* Effect.logWarning(
          "Word timing fell back to linear estimate (word count mismatch).",
          {
            pieceIndex: index,
            expectedWords,
            alignedWords: aligned.length,
            totalWords: words.length,
            pcmDurationSeconds,
          },
        );
      }
      const rawPreview = text.slice(span.start, span.end).replace(/\s+/g, " ").trim();
      const textPreview = rawPreview.length > 80 ? `${rawPreview.slice(0, 77)}...` : rawPreview;
      pieceSummaries.push({
        index,
        spanStart: span.start,
        spanEnd: span.end,
        textPreview,
        startSeconds: Math.round(startSeconds * 1000) / 1000,
        pcmDurationSeconds,
        expectedWords,
        alignedWords: aligned.length,
        totalWords: words.length,
        mode,
        alignMs,
      });
      return timeSpanWords(
        text,
        span,
        complete ? spelled : spelled.map(() => false),
        complete ? aligned : [],
        bounds,
      );
    });

    const push = Effect.fnUntraced(function* (audio: AlignmentAudio) {
      const current = pending[0];
      const done =
        current && (current.span.start !== audio.span.start || current.span.end !== audio.span.end)
          ? pending
          : undefined;
      if (done) pending = [];
      pending.push(audio);
      return done ? yield* alignSpan(done) : [];
    });

    const finish = Effect.suspend(() => {
      const done = pending;
      pending = [];
      return alignSpan(done);
    });

    return { push, finish, pieces: () => [...pieceSummaries] } satisfies AlignmentSession;
  });

  return SpeechAligner.of({ session });
});

export const layer = Layer.effect(SpeechAligner, make);

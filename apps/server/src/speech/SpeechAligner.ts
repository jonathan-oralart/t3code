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

const ONES = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
] as const;
const TENS = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
] as const;

function spellInteger(value: number): string[] {
  if (!Number.isInteger(value) || value < 0 || value > 9999) return [];
  if (value < 20) return [ONES[value]!];
  if (value < 100) {
    const ten = TENS[Math.floor(value / 10)]!;
    const rem = value % 10;
    return rem ? [ten, ONES[rem]!] : [ten];
  }
  if (value < 1000) {
    const head = [ONES[Math.floor(value / 100)]!, "hundred"];
    const rem = value % 100;
    return rem ? [...head, ...spellInteger(rem)] : head;
  }
  const head = [ONES[Math.floor(value / 1000)]!, "thousand"];
  const rem = value % 1000;
  return rem ? [...head, ...spellInteger(rem)] : head;
}

function spellNumberPart(raw: string, hasUnitOrSymbol: boolean): string[] {
  const cleaned = raw.replace(/,/g, "");
  const [intPart, fracPart] = cleaned.split(".");
  if (!intPart || !/^\d{1,4}$/.test(intPart)) return [];
  const intVal = Number(intPart);
  // Skip bare 4-digit years (e.g. 2026) which TTS reads as "twenty twenty six".
  if (!hasUnitOrSymbol && !raw.includes(",") && !fracPart && intVal >= 1900 && intVal <= 2099) {
    return [];
  }
  const out = spellInteger(intVal);
  if (out.length === 0) return [];
  if (fracPart !== undefined) {
    if (!/^\d{1,3}$/.test(fracPart)) return [];
    out.push("point");
    for (const digit of fracPart) out.push(ONES[Number(digit)]!);
  }
  return out;
}

const NUMERIC_TOKEN_RE =
  /^([([{<~#+$€£]*)(\d{1,3}(?:,\d{3})*(?:\.\d{1,3})?|\d{1,4}(?:\.\d{1,3})?)(?:[–—-](\d{1,3}(?:,\d{3})*(?:\.\d{1,3})?|\d{1,4}(?:\.\d{1,3})?))?(%|ms|s|m|x|×)?[)\]},.;:!?]*$/;
const NUMBER_HYPHEN_WORD_RE = /^[([{<]*(\d{1,4})[–—-]([a-zA-Z]+)[)\]},.;:!?]*$/;

function looksNumeric(word: string) {
  return NUMERIC_TOKEN_RE.test(word);
}

function spellEnglishToken(word: string, previousWord: string | undefined): string[] | undefined {
  const bare = word.replace(/^[([{<]+|[)\]},.;:!?]+$/g, "");
  // Dropping a long address can pull the preceding words into its audio. Keep the
  // digits as alignment anchors even when the voice groups them into larger numbers.
  if (
    /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?$/.test(bare) ||
    /^[a-zA-Z][a-zA-Z0-9.-]*:\d{1,5}$/.test(bare)
  ) {
    return bare
      .toLowerCase()
      .match(/[a-z]+|[.:\d]/g)!
      .map((part) => {
        if (part === ".") return "dot";
        if (part === ":") return "colon";
        return ONES[Number(part)] ?? part;
      });
  }
  if (bare === "%") return ["percent"];
  if (previousWord && looksNumeric(previousWord)) {
    if (bare === "s") return ["seconds"];
    if (bare === "ms") return ["milliseconds"];
  }
  const compound = NUMBER_HYPHEN_WORD_RE.exec(word);
  if (compound) {
    const numWords = spellNumberPart(compound[1]!, true);
    const tail = alignerSpelling(compound[2]!);
    if (numWords.length > 0 && tail) return [...numWords, tail];
  }
  const match = NUMERIC_TOKEN_RE.exec(word);
  if (!match) return undefined;
  const [, prefix, first, second, unit] = match;
  if (!first) return undefined;
  const hasUnitOrSymbol = Boolean(unit || second || /[~#$€£]/.test(prefix ?? ""));
  const out = spellNumberPart(first, hasUnitOrSymbol);
  if (out.length === 0) return undefined;
  if (second) {
    const endWords = spellNumberPart(second, true);
    if (endWords.length === 0) return undefined;
    out.push(...endWords);
  }
  if (unit === "%") out.push("percent");
  else if (unit === "s") out.push(first === "1" && !second ? "second" : "seconds");
  else if (unit === "ms") out.push("milliseconds");
  else if (unit === "m") out.push(first === "1" && !second ? "minute" : "minutes");
  return out;
}

function isLikelyEnglishSpan(text: string, span: SpeechSpan, code: string) {
  if (code === "en") return true;
  if (code !== "auto" && code !== "und") return false;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text.slice(span.start, span.end)) {
    if (/[a-zA-Z]/.test(ch)) ascii++;
    else if (/\p{L}/u.test(ch)) nonAscii++;
  }
  return ascii > 0 && nonAscii / (ascii + nonAscii) < 0.05;
}

/**
 * A stretch's `words`, timed from `aligned`: each token consumes `counts[i]` aligned words
 * (spanning from its first to its last), and tokens with count 0 are spread between neighbors.
 */
function timeSpanWords(
  text: string,
  words: ReturnType<typeof textWords>,
  counts: ReadonlyArray<number>,
  aligned: ReadonlyArray<{ readonly startSeconds: number; readonly endSeconds: number }>,
  audio: { readonly startSeconds: number; readonly endSeconds: number },
): SpeechSynthesisWord[] {
  const out: SpeechSynthesisWord[] = [];
  let next = 0;
  let untimed: Array<{ readonly start: number; readonly end: number }> = [];
  let previousEnd = audio.startSeconds;
  let alignedDuration = 0;
  let alignedChars = 0;
  let prevAlignedDuration = 0;
  let prevAlignedChars = 0;
  const spread = (until: number) => {
    if (untimed.length) out.push(...estimateWords(text, untimed, previousEnd, until));
    untimed = [];
  };
  words.forEach((word, index) => {
    const count = counts[index] ?? 0;
    const first = count > 0 ? aligned[next] : undefined;
    const last = count > 0 ? aligned[next + count - 1] : undefined;
    if (count > 0) next += count;
    if (!first || !last) {
      untimed.push(word);
      return;
    }
    const startSeconds = audio.startSeconds + first.startSeconds;
    spread(startSeconds);
    const endSeconds = audio.startSeconds + last.endSeconds;
    out.push({ ...word, startSeconds, endSeconds });
    prevAlignedDuration = alignedDuration;
    prevAlignedChars = alignedChars;
    alignedDuration += Math.max(0, endSeconds - startSeconds);
    alignedChars += Math.max(1, word.end - word.start);
    previousEnd = endSeconds;
  });
  // MMS has no trailing wildcard after the final aligned word, so trailing untimed tokens (such as
  // mixed hashes or non-Latin words) cause the last aligned word to stretch to the end of the PCM.
  if (
    untimed.length > 0 &&
    out.length > 0 &&
    untimed.some((word) => /[\p{L}\p{N}]/u.test(text.slice(word.start, word.end)))
  ) {
    const lastAligned = out[out.length - 1]!;
    const secPerChar =
      prevAlignedChars > 0
        ? Math.min(0.12, Math.max(0.04, prevAlignedDuration / prevAlignedChars))
        : 0.07;
    const maxDuration = Math.max(0.15, (lastAligned.end - lastAligned.start) * secPerChar * 1.25);
    const cappedEnd = lastAligned.startSeconds + maxDuration;
    if (lastAligned.endSeconds > cappedEnd) {
      out[out.length - 1] = { ...lastAligned, endSeconds: cappedEnd };
      previousEnd = cappedEnd;
    }
  }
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
    const allWords = textWords(text);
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
      // Words are sorted and disjoint: the stretch's words are the run from its first word.
      let low = 0;
      let high = allWords.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (allWords[mid]!.start < span.start) low = mid + 1;
        else high = mid;
      }
      let end = low;
      while (end < allWords.length && allWords[end]!.end <= span.end) end++;
      const words = allWords.slice(low, end);
      const expandEnglish = isLikelyEnglishSpan(text, span, code);
      const tokenTexts = words.map((word) => text.slice(word.start, word.end));
      const tokenSpellings: ReadonlyArray<ReadonlyArray<string>> = tokenTexts.map((raw, idx) => {
        if (expandEnglish) {
          const expanded = spellEnglishToken(raw, idx > 0 ? tokenTexts[idx - 1] : undefined);
          if (expanded && expanded.length > 0) return expanded;
        }
        // Mixed digit+letter tokens (e.g. git SHAs like 1700759f or version strings) lose their
        // digits in alignerSpelling, anchoring only a stray letter at the end; leave them untimed
        // so they span the full gap between their neighbors instead of stalling on the prior word.
        if (/\d/.test(raw)) return [];
        const spelled = alignerSpelling(raw);
        return spelled ? [spelled] : [];
      });
      const counts = tokenSpellings.map((entry) => entry.length);
      const expectedWords = counts.reduce((sum, count) => sum + count, 0);
      const transcript = tokenSpellings.flat().join(" ");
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
        words,
        complete ? counts : counts.map(() => 0),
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

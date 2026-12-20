type Span = { readonly start: number; readonly end: number };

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
    const tail = compound[2]!.toLowerCase();
    if (numWords.length > 0) return [...numWords, tail];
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

function isLikelyEnglishSpan(text: string, span: Span, code: string) {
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
 * Rewrites the aligner's `spellings` of a stretch's `words` in place where the voice says something
 * the letters alone miss: English numbers and units become the words spoken, space-separated.
 */
export function spellAsSpoken(
  spellings: Array<string | undefined>,
  text: string,
  span: Span,
  words: ReadonlyArray<Span>,
  code: string,
) {
  const english = isLikelyEnglishSpan(text, span, code);
  const tokens = words.map((word) => text.slice(word.start, word.end));
  tokens.forEach((token, index) => {
    const spoken = english ? spellEnglishToken(token, tokens[index - 1]) : undefined;
    if (spoken?.length) spellings[index] = spoken.join(" ");
    // Mixed digit+letter tokens (e.g. git SHAs like 1700759f or version strings) keep only stray
    // letters as their spelling; leave them untimed so they span the gap between their neighbors.
    else if (/\d/.test(token)) spellings[index] = undefined;
  });
}

type Timed = { readonly startSeconds: number; readonly endSeconds: number };

/**
 * One timing per spelled token from the aligner's timing per spoken word; none when the aligner
 * missed a word. MMS has no trailing wildcard, so a last token followed by untimed words (such as
 * hashes) stretches to the end of the audio; it is capped at the pace of the tokens before it.
 */
export function timeSpokenTokens(
  spellings: ReadonlyArray<string | undefined>,
  text: string,
  words: ReadonlyArray<Span>,
  timed: ReadonlyArray<Timed>,
): ReadonlyArray<Timed> {
  const out: Timed[] = [];
  let next = 0;
  let last = -1;
  let seconds = 0;
  let characters = 0;
  let previous = { seconds, characters };
  for (const [index, spelling] of spellings.entries()) {
    if (!spelling) continue;
    const count = spelling.split(" ").length;
    const first = timed[next];
    const final = timed[next + count - 1];
    if (!first || !final) return [];
    next += count;
    last = index;
    out.push({ startSeconds: first.startSeconds, endSeconds: final.endSeconds });
    previous = { seconds, characters };
    seconds += Math.max(0, final.endSeconds - first.startSeconds);
    characters += Math.max(1, words[index]!.end - words[index]!.start);
  }
  if (next !== timed.length) return [];
  const token = out.at(-1);
  const untimedTail = words
    .slice(last + 1)
    .some((word) => /[\p{L}\p{N}]/u.test(text.slice(word.start, word.end)));
  if (token && untimedTail) {
    const pace =
      previous.characters > 0
        ? Math.min(0.12, Math.max(0.04, previous.seconds / previous.characters))
        : 0.07;
    const longest = Math.max(0.15, (words[last]!.end - words[last]!.start) * pace * 1.25);
    out[out.length - 1] = {
      startSeconds: token.startSeconds,
      endSeconds: Math.min(token.endSeconds, token.startSeconds + longest),
    };
  }
  return out;
}

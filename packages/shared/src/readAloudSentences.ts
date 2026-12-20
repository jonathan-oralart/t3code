import { readAloudPosition, type ReadAloudPosition, type ReadAloudSpeech } from "./readAloud.ts";

/** Spoken offsets where each line or sentence in `text` begins, in ascending order. */
export function readAloudSentenceStarts(text: string): number[] {
  const starts: number[] = [];
  const first = text.search(/\S/);
  if (first === -1) return starts;
  starts.push(first);
  for (const match of text.matchAll(/(?:[.!?؟۔]["'”’)\]]*\s+|\n+\s*|[。！？]["'”’）」』]?\s*)/gu)) {
    const next = match.index + match[0].length;
    if (next < text.length && /\S/.test(text.charAt(next))) {
      starts.push(next);
    }
  }
  return starts;
}

/**
 * The spoken offset to jump to when stepping backward (`-1`) or forward (`1`) by one line/sentence
 * from `at`, or undefined when stepping forward past the last sentence.
 */
export function readAloudStepStart(text: string, at: number, delta: -1 | 1): number | undefined {
  const starts = readAloudSentenceStarts(text);
  if (starts.length === 0) return undefined;
  let current = 0;
  for (let index = 1; index < starts.length; index++) {
    if (starts[index]! <= at) current = index;
    else break;
  }
  const target = current + delta;
  if (target >= starts.length) return undefined;
  return starts[Math.max(0, target)];
}

/**
 * The sentence holding spoken offset `at` as a block with no word, for showing where reading is
 * before its word timings arrive. Null when the offset has no markdown source.
 */
export function readAloudSentencePosition(
  speech: ReadAloudSpeech,
  at: number,
): ReadAloudPosition | null {
  const block = speech.blocks.find((entry) => at >= entry.spokenStart && at < entry.spokenEnd);
  if (!block) return null;
  const local = at - block.spokenStart;
  let start = 0;
  let end = block.spokenEnd - block.spokenStart;
  for (const next of readAloudSentenceStarts(speech.text.slice(block.spokenStart, block.spokenEnd)))
    if (next <= local) start = next;
    else {
      end = next;
      break;
    }
  const offset = block.spokenStart + start;
  const words = [...speech.text.slice(offset, block.spokenStart + end).matchAll(/\S+/g)].flatMap(
    (word) => {
      const position = readAloudPosition(
        speech,
        offset + word.index,
        offset + word.index + word[0].length,
      );
      return position ? [position] : [];
    },
  );
  const [head] = words;
  if (!head) return null;
  const first = words.find((word) => word.word.cue)?.word.cue;
  const last = words.findLast((word) => word.word.cue)?.word.cue;
  return {
    block:
      first && last
        ? {
            start: head.word.start,
            end: Math.max(...words.map((word) => word.word.end)),
            first,
            last,
          }
        : head.block,
    // An empty word with no cue, so renderers tint no word.
    word: { start: head.word.start, end: head.word.start, cue: null },
  };
}

import {
  isListedThreadLineage,
  SPEECH_SYNTHESIS_MAX_TEXT,
  speechSynthesizedSpeed,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisDebugDumpResult,
  type SpeechSynthesisDebugInfo,
  type SpeechSynthesisLevel,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import type { Atom, AtomRegistry } from "effect/reactivity";
import type { PreparedConnection } from "./connection/model.ts";
import type { EnvironmentShellState } from "./state/shell.ts";
import {
  dumpSpeechSynthesisDebug,
  getSpeechSynthesisModels,
  getSpeechSynthesisTimings,
  getThreadLatestReply,
  prepareSpeechSynthesis,
  prewarmSpeechSynthesis,
  startSpeechSynthesis,
} from "./voice-input/index.ts";
import {
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudBlockFrom,
  readAloudPosition,
  readAloudSentencePosition,
  readAloudSentenceStart,
  readAloudSpeech,
  readAloudStepStart,
  smoothReadAloudLevel,
  splitReadAloudSpans,
  spokenWordAt,
  type ReadAloudSpeech,
  type ReadAloudPosition,
  type ReadAloudWords,
  type SpeakMath,
} from "@t3tools/shared/read-aloud";
import { prepareReadAloudEmoji } from "./readAloudEmoji.ts";
import { mSource, msg, type M } from "gt-i18n";

const WARM_INTERVAL_MS = 4 * 60_000;
/** How long after a reply finishes it is still worth prewarming; the environment keeps it this long. */
export const READ_ALOUD_PREWARM_WINDOW_MS = 60 * 60_000;
/** A confirmed prewarm reads as ready this long, inside the environment's TTL, which it restarts. */
const PREWARM_READY_MS = READ_ALOUD_PREWARM_WINDOW_MS - 60_000;
/**
 * A reply prewarmed this recently is not asked again. Later asks recheck it: the environment
 * answers at once while it still holds the piece, and makes it again if it was evicted.
 */
const PREWARM_RECHECK_MS = 5 * 60_000;
const PREWARMED_LIMIT = 50;

/** Notes `key` as asked now, forgetting the oldest past `PREWARMED_LIMIT`; false if asked recently. */
function rememberRecently(seen: Map<string, number>, key: string) {
  // oxlint-disable-next-line effecttsgo/global-date -- Runs outside an Effect runtime.
  const now = Date.now();
  const askedAt = seen.get(key);
  if (askedAt !== undefined && now - askedAt < PREWARM_RECHECK_MS) return false;
  seen.delete(key);
  seen.set(key, now);
  if (seen.size > PREWARMED_LIMIT) seen.delete(seen.keys().next().value!);
  return true;
}

/**
 * The text of each request a reading of `speech` from offset `leadIn` makes. Prewarming uses it
 * too, so the first piece it warms is exactly the one Play asks for.
 */
function readAloudChunks(
  speech: ReadAloudSpeech,
  leadIn: number,
  provider: ReadAloudSettings["provider"],
) {
  // Platform speech engines cap utterance length; environments stream a whole reply.
  return splitReadAloudSpans(
    speech.text.slice(leadIn),
    provider === "system" ? undefined : SPEECH_SYNTHESIS_MAX_TEXT,
  ).map((chunk) => ({ ...chunk, start: leadIn + chunk.start }));
}

/**
 * Asks an environment to load its local model before playback, at most once per interval for each
 * environment and model. A failed request is retried the next time.
 */
export function createReadAloudWarmup(
  warm: (environmentId: EnvironmentId, model: string) => Promise<unknown>,
  now: () => number = Date.now,
) {
  const requested = new Map<string, number>();
  return (settings: ReadAloudSettings) => {
    if (settings.provider !== "local" || !settings.environmentId) return;
    const key = JSON.stringify([settings.environmentId, settings.model]);
    const last = requested.get(key);
    if (last !== undefined && now() - last < WARM_INTERVAL_MS) return;
    requested.set(key, now());
    void warm(settings.environmentId, settings.model).catch(() => requested.delete(key));
  };
}

/** A word as UTF-16 offsets in the text a playback speaks. */
export type SpokenWord = { readonly start: number; readonly end: number };

/** Live timing & audio-clock snapshot exposed by a player for the read-aloud debug HUD. */
export type ReadAloudPlaybackDebugSnapshot = {
  readonly clock: PlaybackClock;
  readonly opensAt: number;
  readonly audioElementCurrentTime?: number;
  readonly readyState?: number;
  readonly bufferedEnd?: number;
  readonly words: ReadonlyArray<SpeechSynthesisWord>;
  readonly currentIndex: number;
  readonly estimated: boolean;
  readonly timingsDone: boolean;
  readonly durationSeconds?: number;
  readonly serverDebug: SpeechSynthesisDebugInfo | null;
};

export type ReadAloudDebugEvent = {
  readonly atMs: number;
  readonly kind: "state" | "word" | "seek" | "speed" | "timings";
  readonly detail: string;
};

export type ReadAloudControllerDebugSnapshot = {
  readonly state: ReadAloudState;
  readonly reading: {
    readonly id: string;
    readonly markdown: string;
    readonly settings: ReadAloudSettings;
    readonly speechText: string;
  } | null;
  readonly chunkStart: number;
  readonly chunkFrom: number;
  readonly chunkEnd: number;
  readonly spokenAt: number;
  readonly highlight: ReadAloudHighlight | null;
  readonly playback: ReadAloudPlaybackDebugSnapshot | null;
  readonly events: ReadonlyArray<ReadAloudDebugEvent>;
};

export type SpeechPlayback = {
  play: () => Promise<void>;
  pause: () => void;
  stop: () => void;
  finished: Promise<void>;
  /** Whether the first piece of audio came from the server's prewarm cache. */
  cached?: boolean;
  /** Reports each word as it is spoken, and null when none is; returns the unsubscribe. */
  words?: (listener: (word: SpokenWord | null) => void) => () => void;
  /** Moves to the word at offset `at` of the text it speaks; false while its time is unknown. */
  seek?: (at: number) => boolean;
  /** Plays at `speed` from now on, for players that can change rate mid-speech. */
  setSpeed?: (speed: number) => void;
  /** Reports how loud what plays is, from 0 to 1, while it plays; returns the unsubscribe. */
  levels?: (listener: (level: number) => void) => () => void;
  /** Live playback & timing diagnostics for the debug HUD. */
  debug?: () => ReadAloudPlaybackDebugSnapshot | null;
  /** Fetches server debug metadata if not yet loaded (e.g. when HUD opens mid-playback). */
  fetchDebug?: () => void;
  /** Saves audio, timings, and client snapshot to disk on the environment. */
  dumpDebug?: (input: {
    readonly note?: string;
    readonly flaggedSeconds?: number;
    readonly clientSnapshot?: unknown;
  }) => Promise<SpeechSynthesisDebugDumpResult | null>;
};

/**
 * What a read-aloud message is reading now, for clients to highlight. `reveal` marks the first
 * one of a reading the user started, which clients bring into view once.
 */
export type ReadAloudHighlight = ReadAloudPosition & {
  readonly id: string;
  readonly reveal?: true;
};

/** Index of the word being spoken at `seconds`: the last one started, or -1 before the first. */
// A seek to a word's start can land up to an MP3 frame before it; that still counts as the word.
const WORD_START_TOLERANCE_SECONDS = 0.06;

function wordIndexAt(words: ReadonlyArray<SpeechSynthesisWord>, seconds: number) {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((words[middle]?.startSeconds ?? Infinity) <= seconds + WORD_START_TOLERANCE_SECONDS) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/** Spreads the words of `text` over its audio by length, with longer pauses after punctuation. */
function estimateWordTimings(text: string, durationSeconds: number): SpeechSynthesisWord[] {
  const matches = [...text.matchAll(/\S+/g)];
  const weights = matches.map(
    ([word]) =>
      word.length + 1 + (/[.!?。！？]$/u.test(word) ? 4 : /[,;:，、；：]$/u.test(word) ? 2 : 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return matches.map((match, index) => {
    const startSeconds = (elapsed / total) * durationSeconds;
    elapsed += weights[index] ?? 0;
    return {
      start: match.index,
      end: match.index + match[0].length,
      startSeconds,
      endSeconds: (elapsed / total) * durationSeconds,
    };
  });
}

export type PlaybackClock = {
  readonly seconds: number;
  readonly rate: number;
  readonly playing: boolean;
};

/** The loudness at `seconds`: the nearest level, or 0 past the levels that have arrived. */
function levelAt(levels: ReadonlyArray<SpeechSynthesisLevel>, seconds: number) {
  let low = 0;
  let high = levels.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (levels[middle]!.seconds <= seconds) low = middle + 1;
    else high = middle - 1;
  }
  const before = levels[high];
  const after = levels[low];
  if (!after) {
    // Past the last level by more than the spacing between levels, the audio is not measured yet.
    const spacing = before && levels[high - 1] ? before.seconds - levels[high - 1]!.seconds : 0;
    return before && seconds - before.seconds <= spacing ? before.level : 0;
  }
  return !before || after.seconds - seconds < seconds - before.seconds ? after.level : before.level;
}

/**
 * Follows a synthesis' word timings on its audio clock; players call `refresh` when the clock
 * moves. Words missing from the environment are estimated once it reports the audio length.
 * `levels` also follows the loudness it measured, for players that cannot measure their audio.
 */
export function createTimedWords(input: {
  readonly text: string;
  readonly load: (
    after: number,
    levelsAfter: number | undefined,
    signal: AbortSignal,
    includeDebug?: boolean,
  ) => Promise<SpeechSynthesisTimings>;
  readonly clock: () => PlaybackClock;
  readonly levels?: boolean;
  readonly includeDebug?: () => boolean;
}) {
  const loading = new AbortController();
  const listeners = new Set<(word: SpokenWord | null) => void>();
  let words: ReadonlyArray<SpeechSynthesisWord> = [];
  const levels: SpeechSynthesisLevel[] = [];
  let estimated = false;
  let timingsDone = false;
  let durationSeconds: number | undefined;
  let serverDebug: SpeechSynthesisDebugInfo | null = null;
  let debugFetchInFlight = false;
  let current = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    clearTimeout(timer);
    timer = undefined;
    if (loading.signal.aborted) return;
    const clock = input.clock();
    const index = wordIndexAt(words, clock.seconds);
    if (index !== current) {
      current = index;
      const word = words[index];
      for (const listener of listeners)
        listener(word ? { start: word.start, end: word.end } : null);
    }
    const next = words[index + 1];
    if (clock.playing && next)
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      timer = setTimeout(
        refresh,
        Math.max(
          0,
          ((next.startSeconds - WORD_START_TOLERANCE_SECONDS - clock.seconds) /
            Math.max(clock.rate, 0.1)) *
            1000,
        ),
      );
  };
  const load = async () => {
    const received: SpeechSynthesisWord[] = [];
    for (;;) {
      const timings = await input.load(
        received.length,
        input.levels ? levels.length : undefined,
        loading.signal,
        input.includeDebug?.() ? true : undefined,
      );
      received.push(...timings.words);
      levels.push(...(timings.levels ?? []));
      words = received;
      if (timings.debug) serverDebug = timings.debug;
      if (timings.durationSeconds !== undefined) durationSeconds = timings.durationSeconds;
      if (timings.done) timingsDone = true;
      if (timings.done && words.length === 0 && timings.durationSeconds) {
        words = estimateWordTimings(input.text, timings.durationSeconds);
        estimated = true;
      }
      refresh();
      if (timings.done) return;
    }
  };
  // Highlighting is best effort; the audio plays on without it.
  void load().catch(() => {});
  return {
    subscribe: (listener: (word: SpokenWord | null) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    getDebugState: () => ({
      words,
      currentIndex: current,
      estimated,
      timingsDone,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      serverDebug,
    }),
    fetchDebug: () => {
      if (serverDebug || debugFetchInFlight || loading.signal.aborted) return;
      debugFetchInFlight = true;
      void input
        .load(words.length, undefined, loading.signal, true)
        .then((timings) => {
          if (timings.debug) serverDebug = timings.debug;
        })
        .catch(() => {})
        .finally(() => {
          debugFetchInFlight = false;
        });
    },
    /**
     * Reports the measured loudness at the playing position each meter interval, smoothed as a
     * player measuring its own audio would; returns the way to stop.
     */
    followLevels: (listener: (level: number) => void) => {
      let level = 0;
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      const timer = setInterval(() => {
        const clock = input.clock();
        const next = smoothReadAloudLevel(
          level,
          clock.playing ? levelAt(levels, clock.seconds) : 0,
        );
        if (next !== level) listener((level = next));
      }, READ_ALOUD_LEVEL_INTERVAL_MS);
      return () => {
        clearInterval(timer);
        listener(0);
      };
    },
    /** When the word holding offset `at` starts, once its timing has arrived. */
    secondsAt: (at: number) => {
      // An estimate can land words early or late, so seeking to one skips or repeats speech.
      if (estimated) return undefined;
      const word = words.find((entry) => entry.end > at);
      // Timings group only at spaces, so one can span sentences that no space separates; its start
      // is an earlier sentence's.
      return word && word.start >= spokenWordAt(input.text, at).start
        ? word.startSeconds
        : undefined;
    },
    stop: () => {
      loading.abort();
      clearTimeout(timer);
      listeners.clear();
    },
  };
}

/** Runs an environment speech request in the client's connection runtime. */
export type RunEnvironmentSpeech = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
) => Promise<A>;

/**
 * Speech made on the read-aloud environment, for clients to play with their own player.
 * `connection` finds a connected environment, or null.
 */
export function createEnvironmentReadAloud(options: {
  readonly connection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly run: RunEnvironmentSpeech;
}) {
  // A reply read in chunks asks for the catalog once, keyed by the reading's signal;
  // successful catalogs are also cached per environment + provider so repeated plays skip /models.
  const CATALOG_CACHE_TTL_MS = 5 * 60_000;
  const catalogs = new WeakMap<AbortSignal, Promise<SpeechSynthesisCatalog>>();
  const catalogCache = new Map<
    string,
    { readonly expiresAt: number; readonly catalog: SpeechSynthesisCatalog }
  >();
  const connected = (environmentId: EnvironmentId | null) => {
    const prepared = environmentId ? options.connection(environmentId) : null;
    if (!prepared)
      throw new Error("Connect to the read-aloud environment selected in Settings → Voice.");
    return prepared;
  };
  const cachedCatalog = (cacheKey: string) => {
    const cached = catalogCache.get(cacheKey);
    // oxlint-disable-next-line effecttsgo/global-date -- Runs outside an Effect runtime.
    return cached && Date.now() < cached.expiresAt ? cached.catalog : undefined;
  };
  const keepCatalog = (cacheKey: string, catalog: SpeechSynthesisCatalog) => {
    if (catalog.error) return;
    catalogCache.set(cacheKey, {
      // oxlint-disable-next-line effecttsgo/global-date -- Runs outside an Effect runtime.
      expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
      catalog,
    });
  };
  const prewarmed = new Map<string, number>();
  return {
    warm: createReadAloudWarmup(async (environmentId, model) => {
      const prepared = options.connection(environmentId);
      if (!prepared) throw new Error("The read-aloud environment is not connected.");
      await options.run(prepareSpeechSynthesis(prepared, model));
    }),
    /**
     * Has Gemini start speaking `text`, the text `start` would send, so playing it soon after
     * starts at once. Each text and voice is asked at most every few minutes; failures are
     * ignored, as Play retries.
     * Resolves with whether the environment has it, so a caller can try again later if not.
     */
    prewarm: async (text: string, settings: ReadAloudSettings): Promise<boolean> => {
      const { provider, environmentId } = settings;
      if (provider !== "google" || !environmentId || !text.trim()) return false;
      const prepared = options.connection(environmentId);
      if (!prepared) return false;
      const key = JSON.stringify([
        environmentId,
        settings.model,
        settings.voice,
        settings.language,
        text,
      ]);
      if (!rememberRecently(prewarmed, key)) return true;
      try {
        const cacheKey = `${environmentId}:${provider}`;
        let catalog = cachedCatalog(cacheKey);
        if (!catalog) {
          catalog = await options.run(getSpeechSynthesisModels(prepared, provider));
          keepCatalog(cacheKey, catalog);
        }
        if (catalog.error) throw new Error(catalog.error);
        // The model `start` sends, so both name the same cached audio.
        const { cached } = await options.run(
          prewarmSpeechSynthesis(prepared, provider, {
            text,
            model: settings.model || catalog.defaultModel,
            voice: settings.voice,
            speed: settings.speed,
            language: settings.language,
          }),
        );
        if (!cached) {
          prewarmed.delete(key);
          return false;
        }
        return true;
      } catch {
        prewarmed.delete(key);
        return false;
      }
    },
    /** The thread's last reply when it is a finished assistant message; null if unreachable. */
    latestReply: async (environmentId: EnvironmentId, threadId: ThreadId) => {
      const prepared = options.connection(environmentId);
      if (!prepared) return null;
      try {
        return (await options.run(getThreadLatestReply(prepared, threadId))).text;
      } catch {
        return null;
      }
    },
    /** Starts speech for `text` from offset `from`; the player plays `url` at `rate(speed)`. */
    start: async (
      text: string,
      settings: ReadAloudSettings,
      signal: AbortSignal,
      from: number | undefined,
    ) => {
      const { provider } = settings;
      if (provider === "off") throw new Error("Enable read aloud in Settings → Voice.");
      if (provider === "system") throw new Error("System voices are read on this device.");
      const prepared = connected(settings.environmentId);
      const cacheKey = `${settings.environmentId ?? ""}:${provider}`;
      let catalog = cachedCatalog(cacheKey);
      if (!catalog) {
        let pending = catalogs.get(signal);
        if (!pending) {
          pending = options.run(getSpeechSynthesisModels(prepared, provider), signal);
          catalogs.set(signal, pending);
        }
        catalog = await pending;
        signal.throwIfAborted();
        keepCatalog(cacheKey, catalog);
      }
      signal.throwIfAborted();
      if (catalog.error) throw new Error(catalog.error);
      const model = settings.model || catalog.defaultModel;
      const { url, token, cached } = await options.run(
        startSpeechSynthesis(prepared, provider, {
          text,
          model,
          voice: settings.voice,
          speed: settings.speed,
          language: settings.language,
          ...(from === undefined ? {} : { from }),
        }),
        signal,
      );
      signal.throwIfAborted();
      // Audio a provider already sped up plays at 1×; later speed changes are relative to it.
      const synthesizedSpeed = speechSynthesizedSpeed(catalog, model, settings.speed);
      return {
        url,
        token,
        cached,
        rate: (speed: number) => speed / synthesizedSpeed,
        /** The audio from `seconds` on, for players that cannot seek a stream of unknown length. */
        urlAt: (seconds: number) => {
          const at = new URL(url);
          at.searchParams.set("at", String(seconds));
          return at.toString();
        },
        /** Follows the speech's word timings, and with `levels` its loudness, on `clock`. */
        timedWords: (clock: () => PlaybackClock, levels: boolean, includeDebug?: () => boolean) =>
          createTimedWords({
            text,
            load: (after, levelsAfter, loading, debug) =>
              options.run(
                getSpeechSynthesisTimings(prepared, token, after, levelsAfter, debug),
                loading,
              ),
            clock,
            levels,
            ...(includeDebug ? { includeDebug } : {}),
          }),
        dumpDebug: (input: {
          readonly note?: string;
          readonly flaggedSeconds?: number;
          readonly clientSnapshot?: unknown;
        }) =>
          options.run(
            dumpSpeechSynthesisDebug(prepared, {
              token,
              ...(input.note === undefined ? {} : { note: input.note }),
              ...(input.flaggedSeconds === undefined
                ? {}
                : { flaggedSeconds: input.flaggedSeconds }),
              ...(input.clientSnapshot === undefined
                ? {}
                : { clientSnapshot: input.clientSnapshot }),
            }),
          ),
      };
    },
  };
}

/** Where in the speech the word at or after markdown offset `from` starts. */
function spokenWordStart(speech: ReadAloudSpeech, from: number, resumeAt?: number) {
  // A hard chunk split can fall inside a word. Looking it up in the whole reply would
  // replay the previous chunk. Reuse the boundary if it still maps to the same source.
  if (resumeAt !== undefined && speech.sources[resumeAt] === from) return resumeAt;
  const at = speech.sources.findIndex((source) => source >= from);
  return at === -1 ? undefined : spokenWordAt(speech.text, at).start;
}

/** Whether a reply's first piece has been prewarmed for instant playback. */
export type ReadAloudPrewarmStatus = "idle" | "warming" | "ready";

/** Whether a reading is idle, making speech, playing, paused, or failed, and for which message. */
export type ReadAloudState = {
  readonly id: string | null;
  readonly status: "idle" | "playing" | "loading" | "paused" | "error";
  readonly cached?: boolean;
  readonly error?: string;
};

/**
 * What message `id`'s read-aloud button does now: read it, resume it, stop it, or cancel the
 * speech still being made for it.
 */
export function readAloudButtonAction(state: ReadAloudState, id: string) {
  if (state.id !== id) return "read" as const;
  if (state.status === "loading") return "cancel" as const;
  if (state.status === "playing") return "stop" as const;
  return state.status === "paused" ? ("resume" as const) : ("read" as const);
}

export function createReadAloudController(
  /** `from` is the offset in `text` where the audio should start, after a spoken lead-in. */
  prepare: (
    text: string,
    settings: ReadAloudSettings,
    signal: AbortSignal,
    from?: number,
  ) => Promise<SpeechPlayback>,
  getMessages: () => Promise<M> = async () => mSource,
  /** Words for the reply's formulas when replies render them, so they are not read as TeX. */
  prepareMath: (markdown: string) => SpeakMath | undefined | Promise<SpeakMath | undefined> = () =>
    undefined,
  /** Warms the first request a reading would make, given its text; false when it could not. */
  prewarmText?: (text: string, settings: ReadAloudSettings) => Promise<boolean>,
) {
  const prewarmReplyKey = (markdown: string, settings: ReadAloudSettings) =>
    JSON.stringify([
      markdown,
      settings.provider,
      settings.environmentId,
      settings.model,
      settings.voice,
      settings.language,
      settings.skipCodeBlocks,
    ]);
  const prewarmedReplies = new Map<string, number>();
  const prewarmStatuses = new Map<string, ReadAloudPrewarmStatus>();
  const readyExpiries = new Map<string, ReturnType<typeof setTimeout>>();
  const clearReadyExpiry = (key: string) => {
    clearTimeout(readyExpiries.get(key));
    readyExpiries.delete(key);
  };
  const prewarmListeners = new Set<() => void>();
  const setPrewarmStatus = (key: string, next: ReadAloudPrewarmStatus) => {
    if (next === "idle") {
      if (!prewarmStatuses.delete(key)) return;
    } else {
      if (prewarmStatuses.get(key) === next) return;
      prewarmStatuses.set(key, next);
      while (prewarmStatuses.size > 64)
        prewarmStatuses.delete(prewarmStatuses.keys().next().value!);
    }
    for (const listener of prewarmListeners) listener();
  };
  let state: ReadAloudState = { id: null, status: "idle" };
  let active: AbortController | null = null;
  let playback: SpeechPlayback | null = null;
  let disposing = false;
  const dispose = (current: SpeechPlayback) => {
    disposing = true;
    try {
      current.stop();
    } finally {
      disposing = false;
    }
  };
  let paused = false;
  let starting = false;
  // The spoken range of the chunk `playback` speaks, and the word it is on, for seeking. Its
  // audio begins at `chunkFrom`, after any lead-in that was spoken only for context.
  let chunkStart = 0;
  let chunkFrom = 0;
  let chunkEnd = 0;
  let spokenAt = 0;
  let activeSpeechText = "";
  let debugEvents: ReadAloudDebugEvent[] = [];
  const pushDebugEvent = (kind: ReadAloudDebugEvent["kind"], detail: string) => {
    // oxlint-disable-next-line effecttsgo/global-date -- Runs outside an Effect runtime.
    debugEvents.push({ atMs: Date.now(), kind, detail });
    if (debugEvents.length > 40) debugEvents = debugEvents.slice(-40);
  };
  const levelListeners = new Set<(level: number) => void>();
  let unlevel: (() => void) | null = null;
  let resumePending: (() => void) | null = null;
  const waitForResume = async () => {
    if (paused)
      await new Promise<void>((resolve) => {
        resumePending = resolve;
      });
  };
  const listeners = new Set<() => void>();
  const publish = (next: ReadAloudState) => {
    if (next.status !== state.status || next.id !== state.id) {
      pushDebugEvent("state", `${next.status}${next.error ? ` (${next.error})` : ""}`);
    }
    state = next;
    for (const listener of listeners) listener();
  };
  // Separate from `state` so a new word re-renders only the message being read.
  let highlight: ReadAloudHighlight | null = null;
  let unfollow: (() => void) | null = null;
  const highlightListeners = new Set<() => void>();
  let revealNext = false;
  const publishHighlight = (next: ReadAloudHighlight | null) => {
    if (next === highlight) return;
    if (next && revealNext) {
      revealNext = false;
      next = { ...next, reveal: true };
    }
    highlight = next;
    for (const listener of highlightListeners) listener();
  };
  // Players measure loudness only while something shows it.
  const followLevels = () => {
    unlevel?.();
    unlevel =
      playback?.levels?.((level) => {
        for (const listener of levelListeners) listener(level);
      }) ?? null;
  };
  const stopLevels = () => {
    unlevel?.();
    unlevel = null;
    for (const listener of levelListeners) listener(0);
  };
  const stopFollowing = () => {
    stopLevels();
    unfollow?.();
    unfollow = null;
    publishHighlight(null);
  };
  // What `start` reads, so a jump within the same reply reads it again with the same settings.
  let reading: {
    readonly id: string;
    readonly markdown: string;
    readonly settings: ReadAloudSettings;
    readonly words: ReadAloudWords;
  } | null = null;
  // Counts starts and user stops, so a start still waiting for its words knows it was superseded.
  let requests = 0;
  const release = () => {
    reading = null;
    stopFollowing();
    active?.abort();
    active = null;
    paused = false;
    starting = false;
    resumePending?.();
    resumePending = null;
    if (playback) dispose(playback);
    playback = null;
    publish({ id: null, status: "idle" });
  };
  const stop = () => {
    requests++;
    release();
  };
  /**
   * Reads `markdown` aloud from the top, or from the first block that ends after markdown offset
   * `from`, such as the paragraph a user picks.
   * Speech is made only from that block on, so a jump does not wait for what comes before it.
   * On a speed change, `resumeAt` keeps the spoken offset and preserves the current pause state.
   */
  const start = async (
    id: string,
    markdown: string,
    settings: ReadAloudSettings,
    from?: number,
    fromWord = false,
    resumeAt?: number,
    reveal = false,
  ) => {
    const request = ++requests;
    // Only replies with formulas or emoji wait for their words, so others start in the same turn.
    const pendingMath = prepareMath(markdown);
    const pendingEmoji = prepareReadAloudEmoji(markdown);
    const words: ReadAloudWords = {
      math: pendingMath instanceof Promise ? await pendingMath.catch(() => undefined) : pendingMath,
      emoji: pendingEmoji && (await pendingEmoji.catch(() => undefined)),
    };
    if (request !== requests) return;
    const speech = readAloudSpeech(markdown, settings.skipCodeBlocks, words);
    activeSpeechText = speech.text;
    const offset =
      from === undefined
        ? 0
        : fromWord
          ? spokenWordStart(speech, from, resumeAt)
          : readAloudBlockFrom(speech, from)?.spokenStart;
    // Nothing is read after `from`, such as in a skipped closing code block: keep reading.
    if (offset === undefined) return;
    // Read after the wait, so a pause or resume made meanwhile is kept.
    const startPaused = resumeAt !== undefined && paused;
    release();
    if (settings.provider === "off") return;
    reading = { id, markdown, settings, words };
    revealNext = reveal;
    // Environments make speech picked up mid-sentence from the sentence's start, for context.
    // Platform engines cannot start partway into their audio, so they start at the word.
    const leadIn =
      fromWord && settings.provider !== "system"
        ? readAloudSentenceStart(speech.text, offset)
        : offset;
    const chunks = readAloudChunks(speech, leadIn, settings.provider);
    if (!chunks.length) return;
    paused = startPaused;
    const owner = new AbortController();
    active = owner;
    // Until its words are timed, a reading shows the sentence it is in.
    const sentence = () => {
      const position = readAloudSentencePosition(speech, spokenAt);
      return position ? { id, ...position } : null;
    };
    try {
      for (const chunk of chunks) {
        publish({ id, status: paused ? "paused" : "loading" });
        const from = Math.max(0, Math.min(offset, chunk.start + chunk.text.length) - chunk.start);
        spokenAt = chunk.start + from;
        publishHighlight(sentence());
        // A speed picked during the reading applies to the chunks after it too.
        const next = await prepare(
          chunk.text,
          reading?.settings ?? settings,
          owner.signal,
          from > 0 ? from : undefined,
        );
        if (active !== owner) {
          dispose(next);
          return;
        }
        playback = next;
        chunkStart = chunk.start;
        chunkFrom = chunk.start + from;
        chunkEnd = chunk.start + chunk.text.length;
        if (next.words)
          unfollow = next.words((word) => {
            if (word) {
              spokenAt = chunk.start + word.start;
              pushDebugEvent(
                "word",
                `${chunk.start + word.start}..${chunk.start + word.end} "${speech.text.slice(chunk.start + word.start, chunk.start + word.end)}"`,
              );
            }
            const position =
              word && readAloudPosition(speech, chunk.start + word.start, chunk.start + word.end);
            publishHighlight(position ? { id, ...position } : word ? null : sentence());
          });
        if (levelListeners.size) followLevels();
        // Playback can fail while the platform is still activating its audio session.
        void next.finished.catch(() => {});
        await waitForResume();
        if (active !== owner) return;
        do {
          starting = true;
          try {
            await next.play();
          } catch (error) {
            // What paused it also kept it from starting, so resuming tries again.
            if (!paused) throw error;
          }
          if (active !== owner) return;
          starting = false;
          if (paused) {
            next.pause();
            await waitForResume();
            if (active !== owner) return;
          } else break;
        } while (active === owner);
        publish({
          id,
          status: "playing",
          ...(next.cached !== undefined ? { cached: next.cached } : {}),
        });
        await next.finished;
        if (active !== owner) return;
        stopFollowing();
        dispose(next);
        playback = null;
      }
      if (active === owner) release();
    } catch (error) {
      if (active !== owner) return;
      const message =
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Could not read this response."));
      if (active !== owner) return;
      release();
      publish({ id, status: "error", error: message });
    }
  };
  const isReading = (id: string) =>
    reading?.id === id && state.status !== "idle" && state.status !== "error";
  const controller = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getHighlight: () => highlight,
    getReadingMarkdown: (id: string) => (reading?.id === id ? reading.markdown : undefined),
    subscribeHighlight: (listener: () => void) => {
      highlightListeners.add(listener);
      return () => {
        highlightListeners.delete(listener);
      };
    },
    stop,
    pause() {
      if (disposing || !active || (state.status !== "playing" && state.status !== "loading"))
        return;
      paused = true;
      publish({ ...state, status: "paused" });
      if (!starting) playback?.pause();
    },
    async resume() {
      if (state.status !== "paused" || !active) return;
      paused = false;
      if (resumePending) {
        const resume = resumePending;
        resumePending = null;
        publish({ ...state, status: "loading" });
        resume();
        return;
      }
      if (starting || !playback) {
        publish({ ...state, status: "loading" });
        return;
      }
      const owner = active;
      const id = state.id;
      try {
        starting = true;
        publish({ ...state, status: "loading" });
        await playback.play();
        if (active === owner) {
          starting = false;
          if (paused) playback.pause();
          else publish({ ...state, status: "playing" });
        }
      } catch {
        if (active !== owner) return;
        if (paused) {
          starting = false;
          return;
        }
        const resolve = await getMessages();
        if (active === owner) {
          release();
          publish({ id, status: "error", error: resolve(msg("Could not resume speech.")) });
        }
      }
    },
    /** Reads as `start` does, and marks its first highlight to be brought into view. */
    start: (
      id: string,
      markdown: string,
      settings: ReadAloudSettings,
      from?: number,
      fromWord = false,
    ) => start(id, markdown, settings, from, fromWord, undefined, true),
    /**
     * Warms the speech that reading `markdown` from the top would request first, for Gemini, whose
     * environment keeps it briefly. The text is made as `start` makes it, words included, so the
     * request matches the one Play sends. A warmed reply reads as ready until the environment may
     * have dropped it, and asking again after a few minutes rechecks it.
     */
    getPrewarmStatus(markdown: string, settings: ReadAloudSettings): ReadAloudPrewarmStatus {
      if (settings.provider !== "google" || !settings.environmentId) return "idle";
      return prewarmStatuses.get(prewarmReplyKey(markdown, settings)) ?? "idle";
    },
    subscribePrewarm(listener: () => void) {
      prewarmListeners.add(listener);
      return () => {
        prewarmListeners.delete(listener);
      };
    },
    async prewarm(markdown: string, settings: ReadAloudSettings) {
      if (!prewarmText || settings.provider !== "google" || !settings.environmentId) return;
      const key = prewarmReplyKey(markdown, settings);
      if (!rememberRecently(prewarmedReplies, key)) return;
      if (prewarmStatuses.get(key) !== "ready") setPrewarmStatus(key, "warming");
      const pendingMath = prepareMath(markdown);
      const pendingEmoji = prepareReadAloudEmoji(markdown);
      const words: ReadAloudWords = {
        math:
          pendingMath instanceof Promise ? await pendingMath.catch(() => undefined) : pendingMath,
        emoji: pendingEmoji && (await pendingEmoji.catch(() => undefined)),
      };
      const speech = readAloudSpeech(markdown, settings.skipCodeBlocks, words);
      activeSpeechText = speech.text;
      const first = readAloudChunks(speech, 0, settings.provider)[0];
      // Not connected yet or failed: a later prewarm of this reply tries again.
      if (!first || !(await prewarmText(first.text, settings))) {
        prewarmedReplies.delete(key);
        clearReadyExpiry(key);
        setPrewarmStatus(key, "idle");
        return;
      }
      clearReadyExpiry(key);
      readyExpiries.set(
        key,
        // oxlint-disable-next-line effecttsgo/global-timers -- Runs outside an Effect runtime.
        setTimeout(() => {
          readyExpiries.delete(key);
          prewarmedReplies.delete(key);
          setPrewarmStatus(key, "idle");
        }, PREWARM_READY_MS),
      );
      setPrewarmStatus(key, "ready");
    },
    /** What message `id`'s read-aloud button does; see `readAloudButtonAction`. */
    async toggle(id: string, markdown: string, settings: ReadAloudSettings) {
      const action = readAloudButtonAction(state, id);
      if (action === "stop" || action === "cancel") stop();
      else if (action === "resume") await controller.resume();
      else await start(id, markdown, settings, undefined, false, undefined, true);
    },
    /** Whether message `id` is being read, paused, or made into speech. */
    isReading,
    /**
     * While message `id` is being read, reads it again from markdown offset `from` with the same
     * settings; null when it is not being read.
     */
    jump(id: string, from: number) {
      return reading && isReading(id) ? start(id, reading.markdown, reading.settings, from) : null;
    },
    /**
     * While message `id` is being read, moves to the word at markdown offset `from`: within the
     * audio when its time is known, otherwise by reading again from that word. With `play`, a paused
     * reading plays from there. Null when `id` is not being read.
     */
    seek(id: string, from: number, play = false) {
      if (!reading || !isReading(id)) return null;
      const speech = readAloudSpeech(
        reading.markdown,
        reading.settings.skipCodeBlocks,
        reading.words,
      );
      const at = spokenWordStart(speech, from);
      if (at === undefined) return null;
      if (at >= chunkFrom && at < chunkEnd && playback?.seek?.(at - chunkStart))
        return play ? controller.resume() : Promise.resolve();
      return start(id, reading.markdown, reading.settings, from, true);
    },
    /** Moves backward (`-1`) or forward (`1`) by one line/sentence in the current reading. */
    step(delta: -1 | 1) {
      if (!reading || state.status === "idle" || state.status === "error") return null;
      const current = reading;
      const speech = readAloudSpeech(
        current.markdown,
        current.settings.skipCodeBlocks,
        current.words,
      );
      const target = readAloudStepStart(speech.text, spokenAt, delta);
      if (target === undefined) return null;
      if (target >= chunkFrom && target < chunkEnd && playback?.seek?.(target - chunkStart)) {
        spokenAt = target;
        return Promise.resolve();
      }
      const from = speech.sources.slice(target).find((source) => source >= 0);
      if (from === undefined) return null;
      return start(current.id, current.markdown, current.settings, from, true, target);
    },
    /** Reads on at `speed`; players that cannot change rate read again from the current word. */
    setSpeed(speed: number) {
      if (!reading) return null;
      const current = reading;
      reading = { ...current, settings: { ...current.settings, speed } };
      if (playback?.setSpeed) {
        playback.setSpeed(speed);
        return Promise.resolve();
      }
      const speech = readAloudSpeech(
        current.markdown,
        current.settings.skipCodeBlocks,
        current.words,
      );
      const from = speech.sources.slice(spokenAt).find((source) => source >= 0);
      return from === undefined
        ? null
        : start(current.id, current.markdown, reading.settings, from, true, spokenAt);
    },
    /** How loud the reply being read is, from 0 to 1, while it plays. */
    subscribeLevel(listener: (level: number) => void) {
      levelListeners.add(listener);
      if (levelListeners.size === 1) followLevels();
      return () => {
        levelListeners.delete(listener);
        if (levelListeners.size) return;
        unlevel?.();
        unlevel = null;
      };
    },
    /** Live snapshot of read-aloud state, clock, timings, and recent events for the debug HUD. */
    getDebugSnapshot(): ReadAloudControllerDebugSnapshot {
      playback?.fetchDebug?.();
      return {
        state,
        reading: reading
          ? {
              id: reading.id,
              markdown: reading.markdown,
              settings: reading.settings,
              speechText: activeSpeechText,
            }
          : null,
        chunkStart,
        chunkFrom,
        chunkEnd,
        spokenAt,
        highlight,
        playback: playback?.debug?.() ?? null,
        events: [...debugEvents],
      };
    },
    /** Writes the active synthesis's audio, timings, and client snapshot to disk on the environment. */
    async dumpDebug(input?: {
      readonly note?: string;
      readonly domSnapshot?: unknown;
    }): Promise<SpeechSynthesisDebugDumpResult | null> {
      if (!playback?.dumpDebug) return null;
      const snapshot = controller.getDebugSnapshot();
      return playback.dumpDebug({
        ...(input?.note ? { note: input.note } : {}),
        ...(snapshot.playback ? { flaggedSeconds: snapshot.playback.clock.seconds } : {}),
        clientSnapshot: {
          ...snapshot,
          domHighlight: input?.domSnapshot ?? null,
        },
      });
    },
  };
  return controller;
}

/** The run whose reply a listed, idle thread last finished, or null. */
function finishedReplyKey(thread: OrchestrationV2ThreadShell): string | null {
  if (
    thread.archivedAt !== null ||
    // Side chats are read like any thread; subagents and workflow steps are not.
    !isListedThreadLineage({ ...thread.lineage, sideChat: false }) ||
    (thread.status !== "idle" && thread.status !== "completed") ||
    thread.activeRunId !== null ||
    thread.latestRunId === null ||
    thread.latestRunStopRequested === true ||
    thread.latestRunBackgroundWake === true ||
    !thread.latestRunCompletedAt
  )
    return null;
  return `${thread.latestRunId}:${DateTime.toEpochMillis(thread.latestRunCompletedAt)}`;
}

/**
 * Prewarms each thread's reply as it finishes in any connected environment, so Play starts at
 * once even in a thread that was never opened. Threads already finished when first seen are left
 * to the timeline, which prewarms the latest reply when shown.
 */
export function startReadAloudBackgroundPrewarm(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentIdsAtom: Atom.Atom<Iterable<EnvironmentId>>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly settings: () => ReadAloudSettings;
  readonly latestReply: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Promise<string | null>;
  readonly prewarm: (markdown: string, settings: ReadAloudSettings) => Promise<void>;
}): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  const prewarmReply = async (environmentId: EnvironmentId, threadId: ThreadId) => {
    const text = await input.latestReply(environmentId, threadId);
    const settings = input.settings();
    if (text !== null) await input.prewarm(text, settings);
  };
  const watch = (environmentId: EnvironmentId) => {
    let seen: Map<ThreadId, OrchestrationV2ThreadShell> | null = null;
    return input.registry.subscribe(
      input.shellStateAtom(environmentId),
      (state) => {
        if (state.status !== "live" || Option.isNone(state.snapshot)) return;
        const prior = seen;
        const next = new Map<ThreadId, OrchestrationV2ThreadShell>();
        const settings = input.settings();
        const enabled = settings.provider === "google" && settings.environmentId !== null;
        // oxlint-disable-next-line effecttsgo/global-date -- Runs outside an Effect runtime.
        const now = Date.now();
        for (const thread of state.snapshot.value.threads) {
          next.set(thread.id, thread);
          const before = prior?.get(thread.id);
          if (prior === null || before === thread || !enabled) continue;
          const key = finishedReplyKey(thread);
          if (key === null || (before !== undefined && finishedReplyKey(before) === key)) continue;
          const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt!);
          if (now - completedAt < READ_ALOUD_PREWARM_WINDOW_MS)
            void prewarmReply(environmentId, thread.id).catch(() => {});
        }
        seen = next;
      },
      { immediate: true },
    );
  };
  const sync = (ids: Iterable<EnvironmentId>) => {
    const active = new Set(ids);
    for (const [environmentId, unsubscribe] of watched) {
      if (active.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of active)
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
  };
  const unsubscribeIds = input.registry.subscribe(input.environmentIdsAtom, sync, {
    immediate: true,
  });
  return () => {
    unsubscribeIds();
    for (const unsubscribe of watched.values()) unsubscribe();
    watched.clear();
  };
}

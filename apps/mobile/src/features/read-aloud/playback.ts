import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { speakSpeechMath } from "@t3tools/client-runtime/voice-input";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { spokenWordAt, type SpeakMath } from "@t3tools/shared/read-aloud";
import { getLocale, getMessages } from "gt-react-native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import * as Option from "effect/Option";
import { AppState, Platform } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import { uuidv4 } from "../../lib/uuid";
import { runSpeech } from "../voice-input/voiceDestination";
import { pcmAudioPlayer } from "../../native/pcmAudioPlayer";
import { createPcmStreamPlayer, type ReadAloudPlayer } from "./pcmStreamPlayer";

const LOCK_SCREEN = { title: "T3 Code", artist: "Read aloud" };
// Whether the reading is on the lock screen through `pcmAudioPlayer` rather than expo-audio.
let onLockScreen = false;
// iOS paused the reading for a notification Siri reads out, a call, or a navigation prompt.
let interrupted = false;

function showOnLockScreen(active: boolean) {
  if (!pcmAudioPlayer || active === onLockScreen) return;
  onLockScreen = active;
  updateLockScreen();
}

/** Follows the reading, not its players, so the controls stay between a long reply's chunks. */
function updateLockScreen() {
  if (!onLockScreen) return pcmAudioPlayer?.setNowPlaying(null);
  const { status } = readAloudController.getSnapshot();
  if (status === "idle" || status === "error") showOnLockScreen(false);
  else pcmAudioPlayer?.setNowPlaying({ ...LOCK_SCREEN, playing: status !== "paused" });
}

function heldBack(settings: ReadAloudSettings) {
  const shouldPause = !settings.backgroundPlayback && AppState.currentState !== "active";
  if (shouldPause) readAloudController.pause();
  // Also paused while the audio session was activating, such as by a second interruption.
  return shouldPause || readAloudController.getSnapshot().status === "paused";
}

function watchForeground(settings: ReadAloudSettings) {
  const subscription = AppState.addEventListener("change", (state) => {
    if (!settings.backgroundPlayback && state !== "active") readAloudController.pause();
  });
  return () => subscription.remove();
}

function systemPlayback(text: string, settings: ReadAloudSettings): SpeechPlayback {
  let done: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  let started = false;
  let offset = 0;
  let generation = 0;
  const listeners = new Set<(word: SpokenWord | null) => void>();
  const player = {
    play() {
      if (heldBack(settings)) return;
      if (started && Platform.OS === "ios") {
        void Speech.resume().catch(fail);
        return;
      }
      started = true;
      const current = ++generation;
      const start = offset;
      Speech.speak(text.slice(start), {
        ...(settings.voice ? { voice: settings.voice } : {}),
        ...(settings.language !== "auto" ? { language: settings.language } : {}),
        rate: Platform.OS === "ios" ? appleSystemSpeechRate(settings.speed) : settings.speed,
        useApplicationAudioSession: true,
        onBoundary: (event: { charIndex: number }) => {
          if (current !== generation) return;
          offset = start + event.charIndex;
          const word = spokenWordAt(text, offset);
          for (const listener of listeners) listener(word);
        },
        onDone: () => {
          if (current === generation) done();
        },
        // iOS can cancel speech it interrupts; the next play then speaks from the last word.
        onStopped: () => {
          if (current === generation) started = false;
        },
        onError: (error) => {
          if (current === generation) fail(error);
        },
      });
    },
    pause() {
      if (Platform.OS === "ios") void Speech.pause().catch(fail);
      else {
        generation++;
        void Speech.stop().catch(fail);
      }
    },
  };
  const stopWatching = watchForeground(settings);
  const session = createAudioPlaybackSession(
    player,
    false,
    (requested, reason) => {
      if (requested) return;
      if (reason === "focus-loss") {
        interrupted = false;
        showOnLockScreen(false);
      }
      readAloudController.pause();
    },
    settings.backgroundPlayback,
    // Lock-screen Play needs the session a paused reading had.
    Platform.OS === "ios" && settings.backgroundPlayback,
    true,
  );
  return {
    play: async () => {
      if (heldBack(settings)) return;
      if (settings.backgroundPlayback) showOnLockScreen(true);
      if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
    },
    pause: () => session.pause(),
    stop: () => {
      stopWatching();
      session.stop();
      generation++;
      void Speech.stop().catch(() => {});
      done();
    },
    finished,
    words: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The whole speech as a file, once the environment has finished making it. */
async function downloadSpeech(url: string, signal: AbortSignal) {
  const file = new File(Paths.cache, `read-aloud-${uuidv4()}.mp3`);
  try {
    return await File.downloadFileAsync(url, file, { signal, idempotent: true });
  } catch (error) {
    deleteSpeech(file);
    throw error;
  }
}

function deleteSpeech(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {}
}

const connection = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
const environmentReadAloud = createEnvironmentReadAloud({ connection, run: runSpeech });

export const warmReadAloud = environmentReadAloud.warm;
export const readAloudLatestReply = environmentReadAloud.latestReply;

/**
 * Words for the reply's formulas when replies render math, as screen readers say them. React Native
 * cannot run Speech Rule Engine, so the read-aloud environment reads them; without math rendering,
 * or without an environment, the reply's TeX is what is read.
 */
function prepareReadAloudMath(markdown: string): Promise<SpeakMath> | undefined {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || !preferences.value.mathRenderingEnabled)
    return undefined;
  const environmentId = preferences.value.readAloud?.environmentId;
  const prepared = environmentId ? connection(environmentId) : null;
  const formulas = markdownMathRanges(markdown);
  if (!prepared || formulas.length === 0) return undefined;
  return runSpeech(speakSpeechMath(prepared, formulas, getLocale())).then(
    ({ words }) => {
      const spoken = new Map(formulas.map((formula, index) => [formula.tex, words[index]]));
      return (tex: string) => spoken.get(tex) ?? undefined;
    },
    // An environment without formula speech reads the TeX, as the reply would without rendering.
    () => () => undefined,
  );
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    if (settings.provider === "system") {
      const voices =
        settings.voice || Platform.OS === "android" ? await Speech.getAvailableVoicesAsync() : [];
      signal.throwIfAborted();
      return systemPlayback(text, {
        ...settings,
        voice: voices.some((voice) => voice.identifier === settings.voice) ? settings.voice : "",
      });
    }
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    const rate = speech.rate(settings.speed);
    // Gemini speech streams as raw PCM on iOS, which starts sooner than AVPlayer's MP3.
    const pcm = Platform.OS === "ios" && settings.provider === "google" ? pcmAudioPlayer : null;
    // AVPlayer needs a finite file to play at a rate other than 1×.
    const file =
      !pcm && Platform.OS === "ios" && rate !== 1 ? await downloadSpeech(speech.url, signal) : null;
    if (file && signal.aborted) deleteSpeech(file);
    signal.throwIfAborted();
    const mp3Player = () => createAudioPlayer(file?.uri ?? speech.url, { updateInterval: 500 });
    const player: ReadAloudPlayer = pcm
      ? createPcmStreamPlayer(pcm, {
          url: speech.url,
          urlAt: speech.urlAt,
          fallback: mp3Player,
          showOnLockScreen,
        })
      : mp3Player();
    if (rate !== 1) player.setPlaybackRate(rate);
    // Where in the speech the player's audio starts: Android opens it again to seek.
    let opensAt = 0;
    const stopWatching = watchForeground(settings);
    const session = createAudioPlaybackSession(
      {
        play() {
          if (!heldBack(settings)) player.play();
        },
        pause: (deactivateSession) => player.pause(deactivateSession),
      },
      false,
      (requested, reason) => {
        if (!requested) {
          if (reason === "focus-loss") interrupted = false;
          // A stream's controls outlast it, until `updateLockScreen` sees the reading end.
          if (reason === "focus-loss" || (reason === "stop" && !onLockScreen))
            player.setActiveForLockScreen(false);
          readAloudController.pause();
        }
      },
      settings.backgroundPlayback,
      // Native lock-screen Play bypasses JS, so a paused player must keep revocable ownership.
      settings.backgroundPlayback,
      true,
    );
    let timed: ReturnType<typeof speech.timedWords> | null = null;
    // The environment measures the loudness: iOS cannot tap a stream of unknown length, and
    // Android samples only with the microphone permission.
    const timedWords = () =>
      (timed ??= speech.timedWords(
        () => ({
          seconds: opensAt + player.currentTime,
          rate: player.playbackRate,
          playing: player.playing,
        }),
        true,
      ));
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      player.addListener("playbackStatusUpdate", (status) => {
        timed?.refresh();
        if (status.didJustFinish) resolve();
        else if (status.error) reject(new Error("Could not play the generated speech."));
        else if (status.pausedNatively && readAloudController.getSnapshot().status === "playing")
          readAloudController.pause();
        else if (
          status.playing &&
          session.requested &&
          readAloudController.getSnapshot().status === "paused"
        )
          void readAloudController.resume();
        else if (
          session.requested &&
          status.isLoaded &&
          // ExoPlayer can be ready with no known duration for streamed speech.
          (Platform.OS === "android"
            ? status.playbackState === "ready"
            : status.duration > 0 && status.currentTime < status.duration) &&
          !status.playing &&
          !status.isBuffering &&
          status.timeControlStatus === "paused" &&
          readAloudController.getSnapshot().status === "playing"
        )
          readAloudController.pause();
      });
    });
    return {
      cached: speech.cached,
      play: async () => {
        if (heldBack(settings)) return;
        if (settings.backgroundPlayback) player.setActiveForLockScreen(true, LOCK_SCREEN);
        if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
      },
      pause: () => session.pause(),
      stop: () => {
        timed?.stop();
        stopWatching();
        session.stop();
        disposeAudioPlayer(player);
        if (file) deleteSpeech(file);
        done();
      },
      finished,
      words: (listener) => timedWords().subscribe(listener),
      seek: (at) => {
        const seconds = timed?.secondsAt(at);
        if (seconds === undefined) return false;
        if (Platform.OS === "android") {
          // ExoPlayer cannot seek a stream of unknown length; the environment opens it there.
          opensAt = seconds;
          player.replace(speech.urlAt(seconds));
          timed?.refresh();
        } else
          void player.seekTo(seconds).then(
            () => timed?.refresh(),
            () => {},
          );
        return true;
      },
      // A new rate is ignored on an iOS stream, so the controller reads on from the current word.
      ...(Platform.OS === "ios" && !file && !pcm
        ? {}
        : {
            setSpeed: (speed: number) => {
              player.setPlaybackRate(speech.rate(speed));
              timed?.refresh();
            },
          }),
      levels: (listener) => timedWords().followLevels(listener),
    };
  },
  getMessages,
  prepareReadAloudMath,
  {
    bufferedChunkSize: async (settings, signal) =>
      // Gemini's PCM stream plays at any speed, so it needs no finished pieces.
      Platform.OS === "ios" &&
      settings.provider !== "google" &&
      (await environmentReadAloud.usesPlayerSpeed(settings, signal))
        ? 200
        : undefined,
  },
  environmentReadAloud.prewarm,
);

// Only a reading the interruption stopped comes back, not one paused before or moved on from since.
readAloudController.subscribe(() => {
  if (readAloudController.getSnapshot().status !== "paused") interrupted = false;
});
readAloudController.subscribe(() => {
  if (onLockScreen) updateLockScreen();
});
pcmAudioPlayer?.addListener("onRemoteCommand", ({ command }) => {
  const paused = readAloudController.getSnapshot().status === "paused";
  if (command === "play" || (command === "toggle" && paused)) void readAloudController.resume();
  else readAloudController.pause();
});
pcmAudioPlayer?.addListener("onInterruption", ({ began, shouldResume }) => {
  if (began) {
    const { status } = readAloudController.getSnapshot();
    if (status !== "playing" && status !== "loading") return;
    readAloudController.pause();
    interrupted = true;
    return;
  }
  const resume = interrupted && shouldResume;
  interrupted = false;
  if (resume) void readAloudController.resume();
});

import type { AudioMetadata, AudioPlayer, AudioStatus } from "expo-audio";

import type { PcmAudioPlayerModule } from "../../native/pcmAudioPlayer";

/** What read aloud follows of a player's status. */
export type ReadAloudPlayerStatus = Pick<
  AudioStatus,
  | "didJustFinish"
  | "error"
  | "playing"
  | "isLoaded"
  | "duration"
  | "currentTime"
  | "isBuffering"
  | "timeControlStatus"
  | "playbackState"
> & {
  /** The system stopped the sound, such as an interruption, without a pause from the app. */
  readonly pausedNatively?: boolean;
};

/** What read aloud uses of a player: expo-audio's, or the native PCM stream's on iOS. */
export type ReadAloudPlayer = Pick<
  AudioPlayer,
  "currentTime" | "playbackRate" | "playing" | "play" | "pause" | "release" | "setPlaybackRate"
> & {
  setActiveForLockScreen(active: boolean, metadata?: AudioMetadata): void;
  seekTo(seconds: number): Promise<void>;
  replace(url: string): void;
  addListener(
    event: "playbackStatusUpdate",
    listener: (status: ReadAloudPlayerStatus) => void,
  ): unknown;
};

const withPcmFormat = (url: string) => {
  const pcm = new URL(url);
  pcm.searchParams.set("format", "pcm");
  return pcm.toString();
};

/**
 * Plays speech as raw PCM streamed into AVAudioEngine, skipping AVPlayer's probe, reconnect and
 * MP3 pre-roll. An environment that cannot send PCM gets the MP3 player from `fallback` instead.
 * Its clock is the speech's, so a reopened stream needs no offset.
 */
export function createPcmStreamPlayer(
  native: PcmAudioPlayerModule,
  options: {
    readonly url: string;
    readonly urlAt: (seconds: number) => string;
    readonly fallback: () => AudioPlayer;
    /** Shows the stream on the lock screen, where expo-audio shows only its own players. */
    readonly showOnLockScreen: (active: boolean) => void;
  },
): ReadAloudPlayer {
  const id = native.create();
  const listeners = new Set<(status: ReadAloudPlayerStatus) => void>();
  let opened = false;
  let heard = false;
  let wantsPlay = false;
  let rate = 1;
  let lockScreen: { active: boolean; metadata?: AudioMetadata | undefined } | null = null;
  let fallback: AudioPlayer | null = null;
  const notify = (status: ReadAloudPlayerStatus) => {
    for (const listener of listeners) listener(status);
  };
  const pcmStatus = (
    status: { playing: boolean; buffering: boolean; currentTime: number },
    extra: Partial<ReadAloudPlayerStatus> = {},
  ): ReadAloudPlayerStatus => ({
    didJustFinish: false,
    error: null,
    playing: status.playing,
    isLoaded: true,
    // A live stream has no known duration.
    duration: 0,
    currentTime: status.currentTime,
    isBuffering: status.buffering,
    timeControlStatus: status.playing
      ? "playing"
      : status.buffering
        ? "waitingToPlayAtSpecifiedRate"
        : "paused",
    playbackState: "ready",
    ...extra,
  });
  const open = (url: string, startSeconds: number) => {
    opened = true;
    native.open(id, withPcmFormat(url), startSeconds);
  };
  const fallBack = () => {
    native.release(id);
    const player = options.fallback();
    fallback = player;
    if (rate !== 1) player.setPlaybackRate(rate);
    options.showOnLockScreen(false);
    if (lockScreen) player.setActiveForLockScreen(lockScreen.active, lockScreen.metadata);
    player.addListener("playbackStatusUpdate", notify);
    if (wantsPlay) player.play();
  };
  const subscriptions = [
    native.addListener("onStatusChange", (event) => {
      if (event.id !== id || fallback) return;
      if (event.playing) heard = true;
      notify(pcmStatus(event, event.pausedNatively ? { pausedNatively: true } : {}));
    }),
    native.addListener("onFinish", (event) => {
      if (event.id !== id || fallback) return;
      notify(pcmStatus(native.getStatus(id), { didJustFinish: true }));
    }),
    native.addListener("onError", (event) => {
      if (event.id !== id || fallback) return;
      if (event.beforeAudio && !heard) fallBack();
      else notify(pcmStatus(native.getStatus(id), { error: event.message }));
    }),
  ];
  return {
    get currentTime() {
      return fallback ? fallback.currentTime : native.getStatus(id).currentTime;
    },
    get playbackRate() {
      return rate;
    },
    get playing() {
      return fallback ? fallback.playing : native.getStatus(id).playing;
    },
    play() {
      wantsPlay = true;
      if (fallback) return fallback.play();
      if (!opened) open(options.url, 0);
      native.play(id);
    },
    pause(deactivateSession) {
      wantsPlay = false;
      // The session is released through audioSession.ts, which expo-audio deactivates.
      if (fallback) fallback.pause(deactivateSession);
      else native.pause(id);
    },
    release() {
      for (const subscription of subscriptions) subscription.remove();
      listeners.clear();
      if (fallback) fallback.release();
      else native.release(id);
    },
    setPlaybackRate(next) {
      rate = next;
      if (fallback) fallback.setPlaybackRate(next);
      else native.setPlaybackRate(id, next);
    },
    setActiveForLockScreen(active, metadata) {
      lockScreen = { active, metadata };
      if (fallback) fallback.setActiveForLockScreen(active, metadata);
      else options.showOnLockScreen(active);
    },
    async seekTo(seconds) {
      if (fallback) return fallback.seekTo(seconds);
      // A live stream cannot be sought; the environment opens it again there.
      open(options.urlAt(seconds), seconds);
    },
    replace(url) {
      if (fallback) fallback.replace(url);
      else open(url, 0);
    },
    addListener(_event, listener) {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
}

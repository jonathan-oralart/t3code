interface PcmPlayerStatus {
  readonly currentTime: number;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly playbackRate: number;
}

interface PcmPlayerEvents {
  /** The system took the app's audio or gave it back, whichever player was using it. */
  readonly onInterruption: { readonly began: boolean; readonly shouldResume: boolean };
  /** The lock screen, Control Center, or headphones. */
  readonly onRemoteCommand: { readonly command: "play" | "pause" | "toggle" };
  readonly onStatusChange: PcmPlayerStatus & {
    readonly id: number;
    /** The system stopped the sound: an interruption, or headphones unplugged. */
    readonly pausedNatively: boolean;
  };
  readonly onFinish: { readonly id: number };
  readonly onError: {
    readonly id: number;
    readonly message: string;
    /** Nothing played yet, such as an environment without raw PCM; the MP3 can play instead. */
    readonly beforeAudio: boolean;
  };
}

/**
 * Plays raw mono s16le PCM as it streams over one HTTP request (`T3PcmPlayer`, iOS). Reads the
 * format from the response's `x-audio-*` headers, and its clock from `x-audio-start-seconds`.
 */
export interface PcmAudioPlayerModule {
  create(): number;
  /** Opens `url`, replacing the player's stream; keeps whether it plays. */
  open(id: number, url: string, startSeconds: number): void;
  play(id: number): void;
  pause(id: number): void;
  setPlaybackRate(id: number, rate: number): void;
  getStatus(id: number): PcmPlayerStatus;
  release(id: number): void;
  /** Shows audio that expo-audio does not play on the lock screen; null takes it off. */
  setNowPlaying(info: { title: string; artist: string; playing: boolean } | null): void;
  addListener<K extends keyof PcmPlayerEvents>(
    event: K,
    listener: (event: PcmPlayerEvents[K]) => void,
  ): { remove(): void };
}

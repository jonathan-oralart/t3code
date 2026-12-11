import type { PcmAudioPlayerModule } from "./pcmAudioPlayer.types";

export type { PcmAudioPlayerModule } from "./pcmAudioPlayer.types";

/** Raw PCM streaming playback is iOS only; other platforms play the MP3. */
export const pcmAudioPlayer: PcmAudioPlayerModule | null = null;

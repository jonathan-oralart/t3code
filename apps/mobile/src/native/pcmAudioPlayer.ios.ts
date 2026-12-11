import { requireOptionalNativeModule } from "expo";

import type { PcmAudioPlayerModule } from "./pcmAudioPlayer.types";

export type { PcmAudioPlayerModule } from "./pcmAudioPlayer.types";

// A dev client built before this module shipped plays the MP3 through expo-audio.
export const pcmAudioPlayer = requireOptionalNativeModule<PcmAudioPlayerModule>("T3PcmPlayer");

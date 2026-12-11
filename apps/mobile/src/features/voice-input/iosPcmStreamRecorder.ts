import type { RecorderState, RecordingStatus } from "expo-audio";
import { requireOptionalNativeModule } from "expo";

import type { NativeVoiceRecorder, VoiceRecordingInput } from "./lazyVoiceRecorder";

export interface NativePcmStreamModule {
  readonly startPcmStream?: () => Promise<void>;
  readonly stopPcmStream?: () => Promise<void>;
  readonly cancelPcmStream?: () => void;
  readonly getPcmStreamStatus?: () => {
    readonly isRecording: boolean;
    readonly durationMillis: number;
    readonly metering: number;
  };
  readonly addListener?: (
    eventName: "onPcmChunk",
    listener: (event: { readonly pcm: Uint8Array }) => void,
  ) => { remove(): void };
}

export function getNativePcmStreamModule(): NativePcmStreamModule | null {
  const mod = requireOptionalNativeModule<NativePcmStreamModule>("T3VoiceTranscription");
  if (
    typeof mod?.startPcmStream !== "function" ||
    typeof mod?.stopPcmStream !== "function" ||
    typeof mod?.cancelPcmStream !== "function" ||
    typeof mod?.getPcmStreamStatus !== "function" ||
    typeof mod?.addListener !== "function"
  ) {
    return null;
  }
  return mod;
}

export function createIosPcmStreamRecorder(
  native: NativePcmStreamModule,
): NativeVoiceRecorder<RecordingStatus, RecorderState> {
  let starting: Promise<void> | null = null;
  let started = false;
  return {
    get uri() {
      return null;
    },
    prepareToRecordAsync: async () => {
      // AVAudioSession is already activated by VoiceInputProvider.configureRecording.
    },
    record: () => {
      started = true;
      starting = native.startPcmStream!().catch(() => {
        started = false;
      });
    },
    stop: async () => {
      if (starting) {
        await starting.catch(() => {});
        starting = null;
      }
      if (!started) return;
      started = false;
      await native.stopPcmStream!();
    },
    getStatus: (): RecorderState => {
      const current = native.getPcmStreamStatus!();
      return {
        canRecord: true,
        isRecording: current?.isRecording ?? false,
        durationMillis: current?.durationMillis ?? 0,
        fileSize: 0,
        mediaServicesDidReset: false,
        metering: current?.metering ?? -160,
        url: null,
      };
    },
    addListener: () => ({ remove() {} }),
    getAvailableInputs: (): ReadonlyArray<VoiceRecordingInput> => [],
    setInput: () => {},
    release: () => {
      started = false;
      starting = null;
      native.cancelPcmStream!();
    },
  };
}

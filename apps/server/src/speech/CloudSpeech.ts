// @effect-diagnostics nodeBuiltinImport:off - ffmpeg time-stretches Gemini PCM when speed != 1.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import {
  SpeechSynthesisError,
  type CloudSpeechSynthesisProvider,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import {
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import { isEncodableFormat, MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "./synthesisAudio.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";
import { alignedWords, mp3Duration, type CharacterAlignment } from "./synthesisTimings.ts";

const isSynthesisError = Schema.is(SpeechSynthesisError);

const readSynthesisBody = Effect.fn("CloudSpeech.readSynthesisBody")(function* (
  response: HttpClientResponse.HttpClientResponse,
  provider: SpeechSynthesisProvider,
  limit: number,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const unavailable = (cause?: unknown) =>
    isSynthesisError(cause)
      ? cause
      : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > limit) return Effect.fail(unavailable());
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.mapError(unavailable),
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const decodeXaiSynthesisCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ voices: Schema.Array(Schema.Struct({ voice_id: Schema.String })) }),
  ),
);

const decodeOpenRouterSynthesisCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optionalKey(Schema.String),
          supported_voices: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        }),
      ),
    }),
  ),
);

const decodeElevenLabsModels = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        model_id: Schema.String,
        name: Schema.optionalKey(Schema.String),
        can_do_text_to_speech: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
);

// `alignment` follows the request text; `normalized_alignment` follows ElevenLabs' rewrite of it.
const decodeElevenLabsTimedChunk = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      audio_base64: Schema.NullOr(Schema.String),
      alignment: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            characters: Schema.Array(Schema.String),
            character_start_times_seconds: Schema.Array(Schema.Finite),
            character_end_times_seconds: Schema.Array(Schema.Finite),
          }),
        ),
      ),
    }),
  ),
);

const decodeElevenLabsVoices = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      voices: Schema.Array(Schema.Struct({ voice_id: Schema.String, name: Schema.String })),
    }),
  ),
);

const decodeGoogleModels = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            displayName: Schema.optionalKey(Schema.String),
            supportedGenerationMethods: Schema.optionalKey(Schema.Array(Schema.String)),
          }),
        ),
      ),
    }),
  ),
);

const decodeGoogleAudioChunk = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      candidates: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            content: Schema.optionalKey(
              Schema.Struct({
                parts: Schema.optionalKey(
                  Schema.Array(
                    Schema.Struct({
                      inlineData: Schema.optionalKey(
                        Schema.Struct({
                          mimeType: Schema.optionalKey(Schema.String),
                          data: Schema.String,
                        }),
                      ),
                    }),
                  ),
                ),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
);

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
  elevenlabs: { url: "https://api.elevenlabs.io/v1/speech-to-text", model: "scribe_v3" },
};
const ELEVENLABS_API = "https://api.elevenlabs.io";
const ELEVENLABS_DEFAULT_MODEL = "eleven_multilingual_v2";
// George, a premade voice every account has, as in ElevenLabs' own examples.
const ELEVENLABS_DEFAULT_VOICE = "JBFqnCBsd6RMkjVDRZzb";
const GOOGLE_API = "https://generativelanguage.googleapis.com";
const VERTEX_GLOBAL_API = "https://aiplatform.googleapis.com";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_TTS_RATE = 24_000;

const decodeGoogleOAuthToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: Schema.String,
      expires_in: Schema.optionalKey(Schema.Number),
    }),
  ),
);

type GoogleAdcFile = {
  readonly type?: string;
  readonly client_id?: string;
  readonly client_secret?: string;
  readonly refresh_token?: string;
  readonly quota_project_id?: string;
};

function readGoogleAdc(): {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly project: string;
} | null {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  const home = process.env.HOME;
  if (!home) return null;
  const adcPath =
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    `${home}/.config/gcloud/application_default_credentials.json`;
  try {
    if (!NodeFS.existsSync(adcPath)) return null;
    const parsed = JSON.parse(NodeFS.readFileSync(adcPath, "utf8")) as GoogleAdcFile;
    if (
      parsed.type !== "authorized_user" ||
      !parsed.client_id ||
      !parsed.client_secret ||
      !parsed.refresh_token ||
      !parsed.quota_project_id
    ) {
      return null;
    }
    return {
      clientId: parsed.client_id,
      clientSecret: parsed.client_secret,
      refreshToken: parsed.refresh_token,
      project: parsed.quota_project_id,
    };
  } catch {
    return null;
  }
}
const GOOGLE_TTS_VOICES = ["Umbriel", "Laomedeia", "Kore", "Autonoe", "Alnilam"] as const;
const GOOGLE_DEFAULT_MODEL = "gemini-2.5-flash-preview-tts";
const GOOGLE_FALLBACK_MODELS = [
  { id: "gemini-2.5-flash-preview-tts", name: "Gemini 2.5 Flash TTS" },
  { id: "gemini-2.5-pro-preview-tts", name: "Gemini 2.5 Pro TTS" },
] as const;

function resolveFfmpegPath() {
  for (const candidate of [
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
  ]) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return "ffmpeg";
}

function timeStretchPcm(
  chunks: Stream.Stream<Uint8Array, unknown>,
  rate: number,
  channels: number,
  speed: number,
): Stream.Stream<Uint8Array, unknown> {
  if (Math.abs(speed - 1) < 0.001) return chunks;
  return Stream.callback<Uint8Array, Error>((queue) =>
    Effect.gen(function* () {
      const proc = NodeChildProcess.spawn(
        resolveFfmpegPath(),
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "s16le",
          "-ar",
          String(rate),
          "-ac",
          String(channels),
          "-i",
          "pipe:0",
          "-filter:a",
          `atempo=${speed}`,
          "-f",
          "s16le",
          "-ar",
          String(rate),
          "-ac",
          String(channels),
          "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      proc.stdout.on("data", (chunk: Buffer) => {
        if (chunk.byteLength > 0) Queue.offerUnsafe(queue, new Uint8Array(chunk));
      });
      proc.on("error", (error) => {
        Queue.failCauseUnsafe(queue, Cause.fail(error));
      });
      proc.on("close", (code) => {
        if (code === 0) Queue.endUnsafe(queue);
        else
          Queue.failCauseUnsafe(
            queue,
            Cause.fail(new Error(`ffmpeg exited with code ${code ?? "unknown"}`)),
          );
      });
      const feeder = yield* chunks.pipe(
        Stream.runForEach((chunk) =>
          Effect.callback<void, Error>((resume) => {
            if (proc.stdin.destroyed || proc.stdin.writableEnded) {
              resume(Effect.void);
              return;
            }
            const ok = proc.stdin.write(chunk, (error) => {
              if (error) resume(Effect.fail(error));
            });
            if (ok) resume(Effect.void);
            else proc.stdin.once("drain", () => resume(Effect.void));
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end();
          }),
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(error instanceof Error ? error : new Error(String(error))),
            );
            proc.kill("SIGKILL");
          }),
        ),
        Effect.forkDetach,
      );
      return Effect.sync(() => {
        if (!proc.killed) proc.kill("SIGKILL");
      }).pipe(Effect.andThen(Fiber.interrupt(feeder)));
    }),
  );
}
// ElevenLabs and Google authenticate with provider-specific headers rather than bearer tokens.
const authorize = (provider: CloudSpeechProvider, key: string) =>
  provider === "elevenlabs"
    ? HttpClientRequest.setHeader("xi-api-key", key)
    : provider === "google"
      ? HttpClientRequest.setHeader("x-goog-api-key", key)
      : HttpClientRequest.bearerToken(Redacted.make(key));
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

const OPENROUTER_DEFAULT_SYNTHESIS_MODEL = "qwen/qwen-audio-3.0-tts-flash";

function synthesisErrorReason(status: number): SpeechSynthesisError["reason"] {
  return status === 401 || status === 403
    ? "rejected-key"
    : status === 429
      ? "rate-limit"
      : "unavailable";
}

type SynthesisBackend = {
  catalog: Omit<SpeechSynthesisCatalog, "models" | "error">;
  models: Effect.Effect<
    { models: SpeechSynthesisCatalog["models"] },
    SpeechSynthesisError | ServerSettingsError
  >;
  request: (
    input: SpeechSynthesisRequest,
  ) => Effect.Effect<
    HttpClientRequest.HttpClientRequest,
    SpeechSynthesisError | ServerSettingsError
  >;
  /** Raw PCM responses are encoded to MP3 here; MP3 responses stream through unchanged. */
  pcmFormat?: (
    response: HttpClientResponse.HttpClientResponse,
    input: SpeechSynthesisRequest,
  ) => { readonly rate: number; readonly channels: number } | undefined;
  /** Extracts raw PCM chunks from a structured stream (such as Gemini SSE responses). */
  pcmStream?: (
    response: HttpClientResponse.HttpClientResponse,
    input: SpeechSynthesisRequest,
  ) => Stream.Stream<Uint8Array, unknown>;
  errorReason: (status: number) => SpeechSynthesisError["reason"];
  /** Responses that interleave audio with timings for each character of the request text. */
  alignedAudio?: (
    response: HttpClientResponse.HttpClientResponse,
  ) => Stream.Stream<
    { readonly audio: Uint8Array; readonly alignment: CharacterAlignment | null },
    unknown
  >;
};

/**
 * MP3 audio, the words of the request text that the audio so far speaks, or the mono PCM that
 * MP3 was encoded from, starting `startSeconds` into the stream, for timing words it lacks.
 */
export type SpeechSynthesisPart =
  | Uint8Array
  | { readonly words: ReadonlyArray<SpeechSynthesisWord> }
  | {
      readonly pcm: Int16Array;
      readonly rate: number;
      readonly startSeconds: number;
      /** The request text this audio speaks, which word timing aligns it to. */
      readonly span: { readonly start: number; readonly end: number };
    };

// gpt-4o-mini-tts accepts 2,000 tokens, which Chinese or Japanese reaches near 2,000 characters,
// and OpenRouter's Seed Audio accepts 3,000 characters. Pieces stream back to back, so small is cheap.
const CLOUD_SYNTHESIS_TEXT_LIMIT = 1000;
const GOOGLE_FIRST_PIECE_LIMIT = 240;
const XAI_SPEECH_RATE = 24_000;
const SYNTHESIS_STALL_TIMEOUT = "30 seconds";
// Gemini's first piece, kept so a reply prewarmed (or played) within the hour starts with no wait.
// Clients warm every thread's finished reply; a piece is at most ~15 s of PCM (~0.7 MB).
const GOOGLE_PIECE_CACHE_SIZE = 32;
const GOOGLE_PIECE_CACHE_TTL_MS = 60 * 60_000;

/** Keeps Gemini's first piece to ~1-2 sentences for lower TTFB while subsequent pieces stay large. */
function splitGoogleSpans(text: string) {
  const trimmed = text.trim();
  if (trimmed.length <= GOOGLE_FIRST_PIECE_LIMIT) {
    return splitReadAloudSpans(text, CLOUD_SYNTHESIS_TEXT_LIMIT);
  }
  const leadOffset = text.length - text.trimStart().length;
  const window = trimmed.slice(0, GOOGLE_FIRST_PIECE_LIMIT);
  const sentence = [...window.matchAll(/[.!?؟۔](?:\s|$)|[。！？]["'”’）」』]?/gu)].at(-1);
  if (!sentence) {
    return splitReadAloudSpans(text, CLOUD_SYNTHESIS_TEXT_LIMIT);
  }
  const cut = sentence.index + sentence[0].length;
  const firstText = trimmed.slice(0, cut).trim();
  const restRaw = trimmed.slice(cut);
  const restTrimmed = restRaw.trim();
  if (!firstText || !restTrimmed) {
    return splitReadAloudSpans(text, CLOUD_SYNTHESIS_TEXT_LIMIT);
  }
  const restOffset = leadOffset + cut + (restRaw.length - restRaw.trimStart().length);
  return [
    { start: leadOffset, text: firstText },
    ...splitReadAloudSpans(restTrimmed, CLOUD_SYNTHESIS_TEXT_LIMIT).map((span) => ({
      start: restOffset + span.start,
      text: span.text,
    })),
  ];
}

function wave(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

function elevenLabsAudioBody(
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model_id", endpoints.elevenlabs.model);
  if (language !== "auto") form.set("language_code", language);
  // Scribe accepts key terms of up to 50 characters and five words.
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (term.length <= 50 && term.split(/\s+/).length <= 5) form.append("keyterms", term);
  }
  form.set("tag_audio_events", "false");
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly synthesisModels: (
      provider: CloudSpeechSynthesisProvider,
    ) => Effect.Effect<SpeechSynthesisCatalog, SpeechSynthesisError | ServerSettingsError>;
    /** MP3 that streams through as the provider produces it, with word timings where it has them. */
    readonly stream: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError | ServerSettingsError>;
    /**
     * Synthesizes the first piece `stream` would request for `request` into the cache, resolving
     * with whether it is cached. Gemini only; never fails.
     */
    readonly prewarm: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<boolean>;
    /** True when the first piece of `request` is already warm or in flight in the cache. */
    readonly isCached: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<boolean>;
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const resolveKey = Effect.fn("CloudSpeech.resolveKey")(function* <E>(
      source: SettingsSecretValue | undefined,
      failure: (reason: "missing-key" | "unreadable-key", cause?: unknown) => E,
    ) {
      if (!source) return yield* Effect.fail(failure("missing-key"));
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const key = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError((cause) => failure("unreadable-key", cause)),
      );
      if (!isApiKey(key)) return yield* Effect.fail(failure("unreadable-key"));
      return key;
    });
    const configured = credentials.pipe(
      Effect.map(({ openai, xai, openrouter, elevenlabs, google }) => ({
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
        elevenlabs: Boolean(elevenlabs),
        google: Boolean(google),
      })),
    );
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const loadSynthesisModels = Effect.fn("CloudSpeech.synthesisModels")(
      function* (provider: CloudSpeechSynthesisProvider) {
        if (provider === "xai" || provider === "elevenlabs" || provider === "google") {
          const source = (yield* credentials)[provider];
          const key = yield* resolveKey(
            source,
            (reason, cause) => new SpeechSynthesisError({ provider, reason, cause }),
          );
          const current = (yield* credentials)[provider];
          if (!source || !current || !sameCredential(source, current))
            return yield* new SpeechSynthesisError({ provider, reason: "key-changed" });
          const unavailable = (cause?: unknown) =>
            isSynthesisError(cause)
              ? cause
              : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
          const get = Effect.fn("CloudSpeech.catalogRequest")(function* (url: string) {
            const response = yield* execute(
              HttpClientRequest.get(url).pipe(authorize(provider, key)),
            ).pipe(Effect.mapError(unavailable));
            if (response.status !== 200)
              return yield* new SpeechSynthesisError({
                provider,
                reason:
                  provider === "google" && response.status === 400
                    ? "rejected-key"
                    : synthesisErrorReason(response.status),
              });
            return new TextDecoder().decode(
              yield* readSynthesisBody(response, provider, 1024 * 1024),
            );
          });
          if (provider === "google") {
            const { models: listed = [] } = yield* get(
              `${GOOGLE_API}/v1beta/models?pageSize=1000`,
            ).pipe(Effect.flatMap(decodeGoogleModels), Effect.mapError(unavailable));
            const discovered = listed
              .map((entry) => ({
                id: entry.name.replace(/^models\//, ""),
                name: entry.displayName?.trim() || entry.name.replace(/^models\//, ""),
                methods: entry.supportedGenerationMethods,
              }))
              .filter(
                (entry) =>
                  entry.id.toLowerCase().includes("tts") &&
                  (!entry.methods || entry.methods.includes("generateContent")),
              )
              .sort((a, b) => {
                const aFlash = a.id.includes("flash") ? 0 : 1;
                const bFlash = b.id.includes("flash") ? 0 : 1;
                return aFlash - bFlash || b.id.localeCompare(a.id);
              })
              .map(({ id, name }) => ({ id, name, voices: [...GOOGLE_TTS_VOICES] }));
            return {
              models:
                discovered.length > 0
                  ? discovered
                  : GOOGLE_FALLBACK_MODELS.map((entry) => ({
                      ...entry,
                      voices: [...GOOGLE_TTS_VOICES],
                    })),
            };
          }
          if (provider === "elevenlabs") {
            const [models, { voices }] = yield* Effect.all([
              get(`${ELEVENLABS_API}/v1/models`).pipe(
                Effect.flatMap(decodeElevenLabsModels),
                Effect.mapError(unavailable),
              ),
              get(`${ELEVENLABS_API}/v2/voices?page_size=100`).pipe(
                Effect.flatMap(decodeElevenLabsVoices),
                Effect.mapError(unavailable),
              ),
            ]);
            const voiceIds = voices.map((voice) => voice.voice_id);
            const voiceNames = Object.fromEntries(
              voices.map((voice) => [voice.voice_id, voice.name]),
            );
            return {
              models: models
                .filter((model) => model.can_do_text_to_speech !== false)
                .map((model) => ({
                  id: model.model_id,
                  name: model.name || model.model_id,
                  voices: voiceIds,
                  voiceNames,
                })),
            };
          }
          const response = yield* execute(
            HttpClientRequest.get("https://api.x.ai/v1/tts/voices").pipe(
              HttpClientRequest.bearerToken(Redacted.make(key)),
            ),
          ).pipe(Effect.mapError(unavailable));
          if (response.status !== 200) return yield* unavailable();
          const catalog = yield* decodeXaiSynthesisCatalog(
            new TextDecoder().decode(yield* readSynthesisBody(response, provider, 1024 * 1024)),
          ).pipe(Effect.mapError(unavailable));
          return {
            models: [
              {
                id: "grok-tts",
                name: "Grok TTS",
                voices: catalog.voices.map((voice) => voice.voice_id),
              },
            ],
          };
        }
        const unavailable = (cause?: unknown) =>
          isSynthesisError(cause)
            ? cause
            : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
        const response = yield* execute(
          HttpClientRequest.get("https://openrouter.ai/api/v1/models?output_modalities=speech"),
        ).pipe(Effect.mapError(unavailable));
        if (response.status !== 200) return yield* unavailable();
        const catalog = yield* decodeOpenRouterSynthesisCatalog(
          new TextDecoder().decode(yield* readSynthesisBody(response, provider, 1024 * 1024)),
        ).pipe(Effect.mapError(unavailable));
        return {
          models: catalog.data.map((model) => ({
            id: model.id,
            name: model.name || model.id,
            voices: model.supported_voices ?? [],
          })),
        };
      },
      (effect, provider) =>
        effect.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1024 * 1024)),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(new SpeechSynthesisError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    const openRouterSpeechModels = yield* Effect.cachedWithTTL(
      loadSynthesisModels("openrouter"),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const GOOGLE_MODELS_CACHE_TTL_MS = 10 * 60_000;
    let googleModelsCache: {
      credential: SettingsSecretValue;
      expiresAt: number;
      value: { models: ReadonlyArray<SpeechSynthesisCatalog["models"][number]> };
    } | null = null;
    const googleSpeechModels = Effect.gen(function* () {
      const source = (yield* credentials).google;
      const now = yield* Clock.currentTimeMillis;
      if (
        source &&
        googleModelsCache &&
        now < googleModelsCache.expiresAt &&
        sameCredential(source, googleModelsCache.credential)
      ) {
        return googleModelsCache.value;
      }
      const value = yield* loadSynthesisModels("google");
      const current = (yield* credentials).google;
      if (current) {
        const fetchedAt = yield* Clock.currentTimeMillis;
        googleModelsCache = {
          credential: current,
          expiresAt: fetchedAt + GOOGLE_MODELS_CACHE_TTL_MS,
          value,
        };
      }
      return value;
    });
    // Cache Vertex AI OAuth2 access tokens in memory (~55 min) so synthesis avoids AI Studio's
    // 100 req/day per-model cap without spawning `gcloud` on every request.
    let vertexTokenCache: {
      readonly accessToken: string;
      readonly project: string;
      readonly expiresAt: number;
    } | null = null;
    const resolveVertexAuth = Effect.fnUntraced(
      function* () {
        const now = yield* Clock.currentTimeMillis;
        if (vertexTokenCache && now < vertexTokenCache.expiresAt) return vertexTokenCache;
        const adc = readGoogleAdc();
        if (!adc) return null;
        const body = new URLSearchParams({
          client_id: adc.clientId,
          client_secret: adc.clientSecret,
          refresh_token: adc.refreshToken,
          grant_type: "refresh_token",
        }).toString();
        const response = yield* execute(
          HttpClientRequest.post(GOOGLE_OAUTH_TOKEN_URL).pipe(
            HttpClientRequest.bodyText(body, "application/x-www-form-urlencoded"),
          ),
        );
        if (response.status !== 200) return null;
        const payload = new TextDecoder().decode(
          yield* readSynthesisBody(response, "google", 64 * 1024),
        );
        const { access_token, expires_in = 3600 } = yield* decodeGoogleOAuthToken(payload);
        const refreshedAt = yield* Clock.currentTimeMillis;
        const next = {
          accessToken: access_token,
          project: adc.project,
          expiresAt: refreshedAt + Math.max(60, expires_in - 300) * 1000,
        };
        vertexTokenCache = next;
        return next;
      },
      (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
    );
    const synthesisBackends = {
      xai: {
        catalog: {
          defaultModel: "grok-tts",
          apiKeyProvider: "xai",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: true,
        },
        models: loadSynthesisModels("xai"),
        request: (input) =>
          Effect.succeed(
            HttpClientRequest.post("https://api.x.ai/v1/tts").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                text: input.text,
                voice_id: input.voice || "eve",
                language: input.language,
                speed: input.speed,
                // PCM, so the words can be timed from it; encoded to MP3 here.
                output_format: { codec: "pcm", sample_rate: XAI_SPEECH_RATE },
              }),
            ),
          ),
        pcmFormat: () => ({ rate: XAI_SPEECH_RATE, channels: 1 }),
        errorReason: synthesisErrorReason,
      },
      openrouter: {
        catalog: {
          defaultModel: "",
          apiKeyProvider: "openrouter",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: false,
        },
        models: openRouterSpeechModels,
        request: Effect.fn("CloudSpeech.openRouterSpeechRequest")(function* (
          input: SpeechSynthesisRequest,
        ) {
          if (!input.model)
            return yield* new SpeechSynthesisError({
              provider: "openrouter",
              reason: "model-unavailable",
            });
          const voice =
            input.voice ||
            (yield* openRouterSpeechModels).models.find((model) => model.id === input.model)
              ?.voices[0];
          return HttpClientRequest.post("https://openrouter.ai/api/v1/audio/speech").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              input: input.text,
              model: input.model,
              ...(voice ? { voice } : {}),
              // Raw audio for every model, so the environment can time each word; the
              // response's content type names its rate.
              response_format: "pcm",
            }),
          );
        }),
        pcmFormat: (response) => {
          const contentType = response.headers["content-type"] ?? "";
          // A model that answers with encoded audio anyway plays as it is, without word timings.
          if (!/^audio\/(?:pcm|l16)\b/i.test(contentType)) return undefined;
          const rate = Number(/(?:^|;)\s*rate\s*=([^;]*)/i.exec(contentType)?.[1] ?? "24000");
          const channels = Number(/(?:^|;)\s*channels\s*=([^;]*)/i.exec(contentType)?.[1] ?? "1");
          return { rate, channels };
        },
        errorReason: synthesisErrorReason,
      },
      elevenlabs: {
        catalog: {
          defaultModel: ELEVENLABS_DEFAULT_MODEL,
          apiKeyProvider: "elevenlabs",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          // Eleven v4 has no speed setting, so players speed up every model alike.
          speedAppliedByProvider: false,
          wordTimings: "provider",
        },
        models: loadSynthesisModels("elevenlabs"),
        request: (input) =>
          Effect.succeed(
            HttpClientRequest.post(
              `${ELEVENLABS_API}/v1/text-to-speech/${encodeURIComponent(
                input.voice || ELEVENLABS_DEFAULT_VOICE,
              )}/stream/with-timestamps?output_format=mp3_44100_64`,
            ).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                text: input.text,
                model_id: input.model || ELEVENLABS_DEFAULT_MODEL,
              }),
            ),
          ),
        errorReason: synthesisErrorReason,
        // One JSON object per line; the alignment of a chunk arrives with or before its audio.
        alignedAudio: (response) =>
          response.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) => line.trim() !== ""),
            Stream.mapEffect((line) => decodeElevenLabsTimedChunk(line)),
            Stream.map((chunk) => ({
              audio: chunk.audio_base64
                ? Uint8Array.from(Buffer.from(chunk.audio_base64, "base64"))
                : new Uint8Array(0),
              alignment: chunk.alignment ?? null,
            })),
          ),
      },
      google: {
        catalog: {
          defaultModel: "",
          apiKeyProvider: "google",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: true,
        },
        models: googleSpeechModels,
        request: Effect.fnUntraced(function* (input: SpeechSynthesisRequest) {
          const model = encodeURIComponent(input.model || GOOGLE_DEFAULT_MODEL);
          const payload = {
            contents: [{ role: "user", parts: [{ text: input.text }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: input.voice || GOOGLE_TTS_VOICES[0],
                  },
                },
              },
            },
          };
          const vertex = yield* resolveVertexAuth();
          if (vertex) {
            return HttpClientRequest.post(
              `${VERTEX_GLOBAL_API}/v1/projects/${encodeURIComponent(
                vertex.project,
              )}/locations/global/publishers/google/models/${model}:streamGenerateContent?alt=sse`,
            ).pipe(
              HttpClientRequest.bearerToken(Redacted.make(vertex.accessToken)),
              HttpClientRequest.setHeader("x-goog-user-project", vertex.project),
              HttpClientRequest.bodyJsonUnsafe(payload),
            );
          }
          return HttpClientRequest.post(
            `${GOOGLE_API}/v1beta/models/${model}:streamGenerateContent?alt=sse`,
          ).pipe(HttpClientRequest.bodyJsonUnsafe(payload));
        }),
        pcmFormat: () => ({ rate: GOOGLE_TTS_RATE, channels: 1 }),
        pcmStream: (response, input) =>
          timeStretchPcm(
            response.stream.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.map((line) => line.trim()),
              Stream.filter((line) => line.startsWith("data:")),
              Stream.map((line) => line.slice(5).trim()),
              Stream.filter((payload) => payload !== "" && payload !== "[DONE]"),
              Stream.mapEffect((payload) => decodeGoogleAudioChunk(payload)),
              Stream.flatMap((chunk) => {
                const buffers: Uint8Array[] = [];
                for (const candidate of chunk.candidates ?? []) {
                  for (const part of candidate.content?.parts ?? []) {
                    if (part.inlineData?.data) {
                      buffers.push(Uint8Array.from(Buffer.from(part.inlineData.data, "base64")));
                    }
                  }
                }
                return Stream.fromIterable(buffers);
              }),
            ),
            GOOGLE_TTS_RATE,
            1,
            input.speed,
          ),
        errorReason: (status) =>
          status === 404 ? "model-unavailable" : synthesisErrorReason(status),
      },
    } satisfies Record<CloudSpeechSynthesisProvider, SynthesisBackend>;
    const synthesisModels = Effect.fn("CloudSpeech.synthesisCatalog")(function* (
      provider: CloudSpeechSynthesisProvider,
    ): Effect.fn.Return<SpeechSynthesisCatalog, SpeechSynthesisError | ServerSettingsError> {
      const backend: SynthesisBackend = synthesisBackends[provider];
      return yield* backend.models.pipe(
        Effect.map(({ models }) => ({
          ...backend.catalog,
          defaultModel:
            provider === "openrouter" &&
            models.some((model) => model.id === OPENROUTER_DEFAULT_SYNTHESIS_MODEL)
              ? OPENROUTER_DEFAULT_SYNTHESIS_MODEL
              : backend.catalog.defaultModel || models[0]?.id || "",
          models,
        })),
        Effect.catchTags({
          SpeechSynthesisError: (error) =>
            Effect.succeed({ ...backend.catalog, models: [], error: error.message }),
        }),
      );
    });
    const synthesizePiece = Effect.fn("CloudSpeech.synthesizePiece")(
      function* (provider: CloudSpeechSynthesisProvider, input: SpeechSynthesisRequest) {
        const unavailable = (cause?: unknown) =>
          isSynthesisError(cause)
            ? cause
            : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
        const source = (yield* credentials)[provider];
        const backend: SynthesisBackend = synthesisBackends[provider];
        const synthesisRequest = yield* backend.request(input);
        // Resolved per piece and after building, which may fetch a catalog, so the key sent is
        // never older than the vault's state at send time.
        const key = yield* resolveKey(
          source,
          (reason, cause) => new SpeechSynthesisError({ provider, reason, cause }),
        );
        const current = (yield* credentials)[provider];
        if (!current || !source || !sameCredential(source, current))
          return yield* new SpeechSynthesisError({ provider, reason: "key-changed" });
        const authorizedRequest =
          provider === "google" && synthesisRequest.headers.authorization
            ? synthesisRequest
            : synthesisRequest.pipe(authorize(provider, key));
        const response = yield* execute(authorizedRequest).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new SpeechSynthesisError({
            provider,
            reason: backend.errorReason(response.status),
          });
        const format = backend.pcmFormat?.(response, input);
        let size = 0;
        const limited = <A extends Uint8Array>(chunks: Stream.Stream<A, unknown>) =>
          chunks.pipe(
            Stream.mapError(unavailable),
            Stream.mapEffect((chunk) =>
              (size += chunk.byteLength) > MAX_SYNTHESIS_BYTES
                ? Effect.fail(unavailable())
                : Effect.succeed(chunk),
            ),
            // The request timeout ends at the headers; a body that stalls must fail too.
            Stream.timeoutOrElse({
              duration: SYNTHESIS_STALL_TIMEOUT,
              orElse: () => Stream.fail(unavailable()),
            }),
          );
        if (format) {
          if (!isEncodableFormat(format.rate, format.channels)) return yield* unavailable();
          // Encoded as it arrives, so reading starts with the first chunk, not the whole reply.
          const encoder = yield* Effect.promise(() =>
            streamingMp3Encoder(format.rate, format.channels),
          );
          let seconds = 0;
          return limited(
            backend.pcmStream ? backend.pcmStream(response, input) : response.stream,
          ).pipe(
            Stream.flatMap((chunk) => {
              const { pcm, mp3 } = encoder.push(chunk);
              const parts: SpeechSynthesisPart[] = [];
              if (pcm.length) {
                parts.push({
                  pcm,
                  rate: format.rate,
                  startSeconds: seconds,
                  span: { start: 0, end: input.text.length },
                });
                seconds += pcm.length / format.rate;
              }
              if (mp3.length) parts.push(mp3);
              return Stream.fromIterable(parts);
            }),
            Stream.concat(
              Stream.suspend(() => {
                const tail = encoder.flush();
                return Stream.fromIterable<SpeechSynthesisPart>(tail.length ? [tail] : []);
              }),
            ),
          );
        }
        const words = alignedWords(input.text);
        const parts: Stream.Stream<SpeechSynthesisPart, unknown> = backend.alignedAudio
          ? backend.alignedAudio(response).pipe(
              Stream.flatMap(({ audio, alignment }) => {
                const spoken = alignment ? words.push(alignment) : [];
                return Stream.fromIterable<SpeechSynthesisPart>(
                  spoken.length ? [{ words: spoken }, audio] : [audio],
                );
              }),
              Stream.concat(
                Stream.suspend(() => {
                  const last = words.end();
                  return Stream.fromIterable<SpeechSynthesisPart>(
                    last.length ? [{ words: last }] : [],
                  );
                }),
              ),
            )
          : response.stream;
        return parts.pipe(
          Stream.mapError(unavailable),
          Stream.mapEffect((part) =>
            part instanceof Uint8Array && (size += part.byteLength) > MAX_SYNTHESIS_BYTES
              ? Effect.fail(unavailable())
              : Effect.succeed(part),
          ),
          // The request timeout ends at the headers; a body that stalls must fail too.
          Stream.timeoutOrElse({
            duration: SYNTHESIS_STALL_TIMEOUT,
            orElse: () => Stream.fail(unavailable()),
          }),
        );
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () =>
              Effect.fail(new SpeechSynthesisError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    // Gemini's first pieces, by everything that shapes their audio. An entry is shared while it is
    // still being made, so a reply played during its prewarm joins it instead of asking twice.
    type CachedPiece = {
      readonly credential: SettingsSecretValue;
      expiresAt: number;
      readonly parts: Array<SpeechSynthesisPart>;
      readonly progress: SubscriptionRef.SubscriptionRef<{
        readonly count: number;
        readonly done: boolean;
      }>;
      failure?: SpeechSynthesisError | ServerSettingsError;
    };
    const GOOGLE_PREWARM_RATE_LIMIT_COOLDOWN_MS = 60_000;
    let googlePrewarmBlockedUntil = 0;
    const googlePieces = new Map<string, CachedPiece>();
    // The request builder's own defaults, so an empty model or voice names the same audio.
    const googlePieceKey = (input: SpeechSynthesisRequest) =>
      JSON.stringify([
        input.model || GOOGLE_DEFAULT_MODEL,
        input.voice || GOOGLE_TTS_VOICES[0],
        input.speed,
        input.language,
        input.text,
      ]);
    const replayPiece = (entry: CachedPiece) =>
      SubscriptionRef.changes(entry.progress).pipe(
        Stream.takeUntil((progress) => progress.done),
        Stream.mapAccum(
          () => 0,
          (sent, progress) => [progress.count, entry.parts.slice(sent, progress.count)] as const,
        ),
        Stream.concat(
          Stream.suspend(() => (entry.failure ? Stream.fail(entry.failure) : Stream.empty)),
        ),
      );
    /** The cached or in-flight audio of one Gemini piece, starting it if there is none. */
    const cachedGooglePiece = Effect.fnUntraced(function* (input: SpeechSynthesisRequest) {
      const credential = (yield* credentials).google;
      if (!credential)
        return yield* new SpeechSynthesisError({ provider: "google", reason: "missing-key" });
      const now = yield* Clock.currentTimeMillis;
      for (const [key, entry] of googlePieces)
        if (entry.expiresAt <= now || !sameCredential(entry.credential, credential))
          googlePieces.delete(key);
      const key = googlePieceKey(input);
      const cached = googlePieces.get(key);
      if (cached) {
        // Most recently used last, so the oldest is evicted first. Each use restarts the TTL, so a
        // client that confirmed a piece can count on it for the TTL from then.
        cached.expiresAt = now + GOOGLE_PIECE_CACHE_TTL_MS;
        googlePieces.delete(key);
        googlePieces.set(key, cached);
        return replayPiece(cached);
      }
      const entry: CachedPiece = {
        credential,
        expiresAt: now + GOOGLE_PIECE_CACHE_TTL_MS,
        parts: [],
        progress: yield* SubscriptionRef.make({ count: 0, done: false }),
      };
      googlePieces.set(key, entry);
      while (googlePieces.size > GOOGLE_PIECE_CACHE_SIZE)
        googlePieces.delete(googlePieces.keys().next().value!);
      // Detached from whoever asked first, so a stopped reading or a finished prewarm request
      // leaves the piece to finish for the next one; synthesizePiece bounds how long it runs.
      yield* synthesizePiece("google", input).pipe(
        Effect.flatMap(
          Stream.runForEach((part) =>
            Effect.sync(() => entry.parts.push(part)).pipe(
              Effect.andThen(
                SubscriptionRef.update(entry.progress, (progress) => ({
                  ...progress,
                  count: entry.parts.length,
                })),
              ),
            ),
          ),
        ),
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (Exit.isFailure(exit)) {
              // Failures are never kept: the next reading asks again.
              if (googlePieces.get(key) === entry) googlePieces.delete(key);
              const failure = Option.getOrElse(
                Cause.findErrorOption(exit.cause),
                () => new SpeechSynthesisError({ provider: "google", reason: "unavailable" }),
              );
              entry.failure = failure;
              if (isSynthesisError(failure) && failure.reason === "rate-limit") {
                return Clock.currentTimeMillis.pipe(
                  Effect.flatMap((failedAt) =>
                    Effect.sync(() => {
                      googlePrewarmBlockedUntil = failedAt + GOOGLE_PREWARM_RATE_LIMIT_COOLDOWN_MS;
                    }),
                  ),
                  Effect.andThen(
                    SubscriptionRef.update(entry.progress, (progress) => ({
                      ...progress,
                      done: true,
                    })),
                  ),
                );
              }
            }
            return SubscriptionRef.update(entry.progress, (progress) => ({
              ...progress,
              done: true,
            }));
          }),
        ),
        Effect.ignore,
        Effect.forkDetach,
      );
      return replayPiece(entry);
    });
    const isCached = Effect.fnUntraced(
      function* (provider: CloudSpeechSynthesisProvider, request: SpeechSynthesisRequest) {
        if (provider !== "google") return false;
        const first = splitGoogleSpans(request.text)[0];
        if (!first) return false;
        const credential = (yield* credentials).google;
        if (!credential) return false;
        const now = yield* Clock.currentTimeMillis;
        const key = googlePieceKey({
          text: first.text,
          model: request.model,
          voice: request.voice,
          speed: request.speed,
          language: request.language,
        });
        const entry = googlePieces.get(key);
        return Boolean(
          entry &&
          entry.expiresAt > now &&
          sameCredential(entry.credential, credential) &&
          !entry.failure,
        );
      },
      (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
    );
    const prewarm = Effect.fn("CloudSpeech.prewarm")(function* (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) {
      if (provider !== "google") return false;
      const first = splitGoogleSpans(request.text)[0];
      if (!first) return false;
      const now = yield* Clock.currentTimeMillis;
      if (now < googlePrewarmBlockedUntil) return false;
      return yield* cachedGooglePiece({
        text: first.text,
        model: request.model,
        voice: request.voice,
        speed: request.speed,
        language: request.language,
      }).pipe(
        Effect.flatMap(Stream.runDrain),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    });
    // Pieces play back to back as one stream; each is requested once the last one ends. A piece's
    // words move to its place in the request text and to where its audio starts.
    const stream = (provider: CloudSpeechSynthesisProvider, request: SpeechSynthesisRequest) =>
      Stream.suspend(() => {
        let elapsed = 0;
        const spans =
          provider === "google"
            ? splitGoogleSpans(request.text)
            : splitReadAloudSpans(request.text, CLOUD_SYNTHESIS_TEXT_LIMIT);
        return Stream.fromIterable(spans.map((span, index) => ({ span, index }))).pipe(
          // Some providers return audio only once a whole piece is spoken, so the next piece is
          // requested while this one plays. Gemini's first piece may already be cached.
          Stream.mapEffect(
            ({ span, index }) =>
              (provider === "google" && index === 0
                ? cachedGooglePiece({ ...request, text: span.text })
                : synthesizePiece(provider, { ...request, text: span.text })
              ).pipe(Effect.map((parts) => ({ span, parts }))),
            { concurrency: 2 },
          ),
          Stream.flatMap(({ span, parts }) =>
            Stream.suspend(() => {
              const offset = elapsed;
              const duration = mp3Duration();
              return parts.pipe(
                Stream.map((part): SpeechSynthesisPart => {
                  if (part instanceof Uint8Array) {
                    duration.push(part);
                    return part;
                  }
                  if ("pcm" in part)
                    return {
                      ...part,
                      startSeconds: part.startSeconds + offset,
                      span: {
                        start: part.span.start + span.start,
                        end: part.span.end + span.start,
                      },
                    };
                  return {
                    words: part.words.map((word) => ({
                      start: word.start + span.start,
                      end: word.end + span.start,
                      startSeconds: word.startSeconds + offset,
                      endSeconds: word.endSeconds + offset,
                    })),
                  };
                }),
                Stream.onEnd(
                  Effect.sync(() => {
                    elapsed = offset + duration.seconds;
                  }),
                ),
              );
            }),
          ),
          Stream.withSpan("CloudSpeech.stream"),
        );
      });
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
      ) {
        if (provider === "google")
          return yield* new CloudSpeechError({ provider, reason: "unavailable" });
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const samples = yield* Effect.try({
          try: () => decodeSpeechPcm(pcm),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const key = yield* resolveKey(
          source,
          (reason, cause) => new CloudSpeechError({ provider, reason, cause }),
        );
        const audio = wave(samples);
        const request = HttpClientRequest.post(endpoints[provider].url).pipe(
          authorize(provider, key),
          provider === "openrouter"
            ? openRouterBody(model!, audio, language)
            : provider === "elevenlabs"
              ? elevenLabsAudioBody(audio, language, options)
              : audioBody(provider, audio, language, options),
        );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = (yield* credentials)[provider];
        if (!source || !current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        const response = yield* execute(request).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new CloudSpeechError({
            provider,
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 404 && provider === "openrouter"
                    ? "model-unavailable"
                    : "unavailable",
          });
        const { text } = yield* HttpClientResponse.schemaBodyJson(
          EnvironmentSpeechTranscriptionResult,
        )(response).pipe(Effect.mapError(unavailable));
        const corrected = applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    return CloudSpeech.of({
      configured,
      models,
      setKey,
      transcribe,
      synthesisModels,
      stream,
      prewarm,
      isCached,
    });
  }),
);

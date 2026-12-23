// oxlint-disable effecttsgo/node-builtin-import -- reads Google ADC credentials from disk for Vertex auth.
import * as NodeFS from "node:fs";
import {
  SpeechSynthesisError,
  type CloudSpeechSynthesisProvider,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechCredentials, ServerSettingsError } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type { SpeechSynthesisPart, SynthesisBackend } from "./CloudSpeech.ts";

const isSynthesisError = Schema.is(SpeechSynthesisError);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

type Credentials = Effect.Effect<typeof CloudSpeechCredentials.Type, ServerSettingsError>;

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

const GOOGLE_FIRST_PIECE_LIMIT = 240;
// Gemini returns PCM without word timings, so each piece must finish synthesizing and force-aligning
// before playback catches up to it (at 1.5x, 1,000-char pieces stall highlights for 5+ seconds).
const GOOGLE_PIECE_LIMIT = 350;
// Gemini's first piece, kept so a reply prewarmed (or played) within the hour starts with no wait.
// Clients warm every thread's finished reply; a piece is at most ~15 s of PCM (~0.7 MB).
const GOOGLE_PIECE_CACHE_SIZE = 32;
const GOOGLE_PIECE_CACHE_TTL_MS = 60 * 60_000;

/** Keeps Gemini's first piece short for TTFB and subsequent pieces small enough to align ahead of playback. */
function splitGoogleSpans(text: string) {
  const trimmed = text.trim();
  if (trimmed.length <= GOOGLE_FIRST_PIECE_LIMIT) {
    return splitReadAloudSpans(text, GOOGLE_PIECE_LIMIT);
  }
  const leadOffset = text.length - text.trimStart().length;
  const window = trimmed.slice(0, GOOGLE_FIRST_PIECE_LIMIT);
  const sentence = [...window.matchAll(/[.!?؟۔](?:\s|$)|[。！？]["'”’）」』]?/gu)].at(-1);
  if (!sentence) {
    return splitReadAloudSpans(text, GOOGLE_PIECE_LIMIT);
  }
  const cut = sentence.index + sentence[0].length;
  const firstText = trimmed.slice(0, cut).trim();
  const restRaw = trimmed.slice(cut);
  const restTrimmed = restRaw.trim();
  if (!firstText || !restTrimmed) {
    return splitReadAloudSpans(text, GOOGLE_PIECE_LIMIT);
  }
  const restOffset = leadOffset + cut + (restRaw.length - restRaw.trimStart().length);
  return [
    { start: leadOffset, text: firstText },
    ...splitReadAloudSpans(restTrimmed, GOOGLE_PIECE_LIMIT).map((span) => ({
      start: restOffset + span.start,
      text: span.text,
    })),
  ];
}

/** The pieces a reading of `text` is requested in. */
export const synthesisSpans = (
  provider: CloudSpeechSynthesisProvider,
  text: string,
  limit: number,
) => (provider === "google" ? splitGoogleSpans(text) : splitReadAloudSpans(text, limit));

/** Sends the API key, unless the request already carries a Vertex token. */
export const authorizeGemini = (key: string) => (request: HttpClientRequest.HttpClientRequest) =>
  request.headers.authorization
    ? request
    : HttpClientRequest.setHeader(request, "x-goog-api-key", key);

/** The Gemini provider for CloudSpeech, which lends it its credential and request handling. */
export const makeGeminiBackend = (deps: {
  readonly credentials: Credentials;
  readonly resolveKey: (
    source: SettingsSecretValue | undefined,
    failure: (reason: "missing-key" | "unreadable-key", cause?: unknown) => SpeechSynthesisError,
  ) => Effect.Effect<string, SpeechSynthesisError>;
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
  readonly readSynthesisBody: (
    response: HttpClientResponse.HttpClientResponse,
    provider: "google",
    limit: number,
  ) => Effect.Effect<Uint8Array, SpeechSynthesisError>;
  readonly synthesisErrorReason: (status: number) => SpeechSynthesisError["reason"];
}): SynthesisBackend => {
  const { credentials, resolveKey, execute, readSynthesisBody, synthesisErrorReason } = deps;
  const failure = (reason: SpeechSynthesisError["reason"], cause?: unknown) =>
    new SpeechSynthesisError({ provider: "google", reason, cause });
  const unavailable = (cause?: unknown) =>
    isSynthesisError(cause) ? cause : failure("unavailable", cause);
  const loadModels = Effect.fn("GeminiSpeech.models")(
    function* () {
      const source = (yield* credentials).google;
      const key = yield* resolveKey(source, failure);
      const current = (yield* credentials).google;
      if (!source || !current || !sameCredential(source, current))
        return yield* failure("key-changed");
      const response = yield* execute(
        HttpClientRequest.get(`${GOOGLE_API}/v1beta/models?pageSize=1000`).pipe(
          authorizeGemini(key),
        ),
      ).pipe(Effect.mapError(unavailable));
      if (response.status !== 200)
        return yield* failure(
          response.status === 400 ? "rejected-key" : synthesisErrorReason(response.status),
        );
      const { models: listed = [] } = yield* decodeGoogleModels(
        new TextDecoder().decode(yield* readSynthesisBody(response, "google", MAX_CATALOG_BYTES)),
      ).pipe(Effect.mapError(unavailable));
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
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1024 * 1024)),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () => Effect.fail(failure("unavailable")),
        }),
      ),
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
    const value = yield* loadModels();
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
  return {
    catalog: {
      defaultModel: "",
      apiKeyProvider: "google",
      supportsModelSelection: true,
      supportsVoiceSelection: true,
      // Gemini has no speed parameter; streaming 1x audio lets clients change rate cleanly without double time-stretching.
      speedAppliedByProvider: false,
    },
    models: googleSpeechModels,
    request: Effect.fnUntraced(function* (input: SpeechSynthesisRequest) {
      const model = encodeURIComponent(input.model || GOOGLE_DEFAULT_MODEL);
      const payload = {
        // Gemini sometimes skips a line after a newline, such as a trailing "1. Heading.", and
        // blocks already end in punctuation, so spaces keep the pauses and every word.
        contents: [{ role: "user", parts: [{ text: input.text.replaceAll("\n", " ") }] }],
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
    pcmStream: (response) =>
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
    errorReason: (status) => (status === 404 ? "model-unavailable" : synthesisErrorReason(status)),
  };
};

/** Caches Gemini's first pieces, so a prewarmed reading starts at once. */
export const makeGeminiPieces = (deps: {
  readonly credentials: Credentials;
  readonly synthesizePiece: (
    provider: CloudSpeechSynthesisProvider,
    input: SpeechSynthesisRequest,
  ) => Effect.Effect<
    Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError>,
    SpeechSynthesisError | ServerSettingsError
  >;
}) => {
  const { credentials, synthesizePiece } = deps;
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
  /** The audio of one piece of `request`, then a cue to time its words if it came as PCM. */
  const requestPiece = (
    provider: CloudSpeechSynthesisProvider,
    request: SpeechSynthesisRequest,
    span: { readonly start: number; readonly text: string },
  ) => {
    const input = { ...request, text: span.text };
    const first = request.text.slice(0, span.start).trim() === "";
    return (
      provider === "google" && first ? cachedGooglePiece(input) : synthesizePiece(provider, input)
    ).pipe(
      Effect.map((parts) => {
        let sawPcm = false;
        return parts.pipe(
          Stream.tap((part) =>
            Effect.sync(() => {
              if (!(part instanceof Uint8Array) && "pcm" in part) sawPcm = true;
            }),
          ),
          // Aligns this piece as soon as its PCM ends instead of waiting for the next piece.
          Stream.concat(
            Stream.suspend(() =>
              sawPcm ? Stream.succeed<SpeechSynthesisPart>({ alignFlush: true }) : Stream.empty,
            ),
          ),
        );
      }),
    );
  };
  return { isCached, prewarm, requestPiece };
};

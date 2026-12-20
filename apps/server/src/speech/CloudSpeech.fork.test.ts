import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

it.effect("discovers Gemini TTS models and streams SSE PCM audio as MP3", () =>
  Effect.gen(function* () {
    const pcm = Buffer.alloc(4800);
    const sse = `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/L16;codec=pcm;rate=24000",
                  data: pcm.toString("base64"),
                },
              },
            ],
          },
        },
      ],
    })}\n\n`;
    const upstream = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/v1beta/models?pageSize=1000")) {
        return Response.json({
          models: [
            {
              name: "models/gemini-2.5-flash-preview-tts",
              displayName: "Gemini 2.5 Flash TTS",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-2.5-pro-preview-tts",
              displayName: "Gemini 2.5 Pro TTS",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        });
      }
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("google", Redacted.make("AIza-test-key"));
    const catalog = yield* service
      .synthesisModels("google")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(catalog.defaultModel).toBe("gemini-2.5-flash-preview-tts");
    expect(catalog.models).toEqual([
      {
        id: "gemini-2.5-flash-preview-tts",
        name: "Gemini 2.5 Flash TTS",
        voices: ["Umbriel", "Laomedeia", "Kore", "Autonoe", "Alnilam"],
      },
      {
        id: "gemini-2.5-pro-preview-tts",
        name: "Gemini 2.5 Pro TTS",
        voices: ["Umbriel", "Laomedeia", "Kore", "Autonoe", "Alnilam"],
      },
    ]);
    const parts = yield* service
      .stream("google", {
        text: "Hello from Gemini.",
        model: "gemini-2.5-flash-preview-tts",
        voice: "Kore",
        speed: 1,
        language: "auto",
      })
      .pipe(Stream.runCollect, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const mp3Bytes = parts
      .filter((part): part is Uint8Array => part instanceof Uint8Array)
      .reduce((total, chunk) => total + chunk.byteLength, 0);
    expect(mp3Bytes).toBeGreaterThan(0);
    const [ttsUrl, ttsInit] = upstream.mock.calls[1]!;
    expect(String(ttsUrl)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:streamGenerateContent?alt=sse",
    );
    expect(new Headers(ttsInit?.headers).get("x-goog-api-key")).toBe("AIza-test-key");
    const payload = JSON.parse(yield* Effect.promise(() => new Response(ttsInit?.body).text()));
    expect(payload).toMatchObject({
      contents: [{ role: "user", parts: [{ text: "Hello from Gemini." }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: "Kore",
            },
          },
        },
      },
    });
    expect(catalog.speedAppliedByProvider).toBe(false);
    const fastParts = yield* service
      .stream("google", {
        text: "Hello from Gemini.",
        model: "gemini-2.5-flash-preview-tts",
        voice: "Kore",
        speed: 1.5,
        language: "auto",
      })
      .pipe(Stream.runCollect, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const fastMp3Bytes = fastParts
      .filter((part): part is Uint8Array => part instanceof Uint8Array)
      .reduce((total, chunk) => total + chunk.byteLength, 0);
    expect(fastMp3Bytes).toBe(mp3Bytes);
    // Speed is applied on the client, so playing at another speed reuses the cached 1x piece.
    expect(upstream).toHaveBeenCalledTimes(2);
  }),
);

const geminiPieceTexts = (upstream: ReturnType<typeof vi.fn<typeof fetch>>) =>
  Promise.all(
    upstream.mock.calls
      .filter(([url]) => String(url).includes(":streamGenerateContent"))
      .map(
        async ([, init]) =>
          (
            JSON.parse(await new Response(init?.body).text()) as {
              contents: [{ parts: [{ text: string }] }];
            }
          ).contents[0].parts[0].text,
      ),
  );

const geminiAudio = () =>
  new Response(
    `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/L16;codec=pcm;rate=24000",
                  data: Buffer.alloc(4800).toString("base64"),
                },
              },
            ],
          },
        },
      ],
    })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const isPcmPart = (
  part: CloudSpeech.SpeechSynthesisPart,
): part is Extract<CloudSpeech.SpeechSynthesisPart, { readonly pcm: Int16Array }> =>
  typeof part === "object" && "pcm" in part;

const makeGeminiSpeech = Effect.gen(function* () {
  const service = yield* CloudSpeech.CloudSpeech.pipe(
    Effect.provide(
      CloudSpeech.layer.pipe(
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      ),
    ),
  );
  yield* service.setKey("google", Redacted.make("AIza-test-key"));
  return service;
});

// A first sentence, then more than 240 characters with no sentence end, so Gemini gets two pieces.
const FIRST_SENTENCE = "Here is the first sentence of the reply.";
const REST = "and then the reply keeps going ".repeat(10).trim();
const REPLY = `${FIRST_SENTENCE} ${REST}`;
const geminiRequest = (text: string) => ({
  text,
  model: "",
  voice: "",
  speed: 1,
  language: "en",
});

it.effect("prewarms only Gemini's first piece, which a later reading replays from cache", () =>
  Effect.gen(function* () {
    let called: () => void = () => {};
    const firstCall = new Promise<void>((resolve) => (called = resolve));
    const upstream = vi.fn<typeof fetch>(async () => {
      called();
      return geminiAudio();
    });
    const service = yield* makeGeminiSpeech;
    yield* service
      .prewarm("google", geminiRequest(REPLY))
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* Effect.promise(() => firstCall);
    expect(yield* Effect.promise(() => geminiPieceTexts(upstream))).toEqual([FIRST_SENTENCE]);

    // The model and voice the request builder defaults to name the same cached audio.
    const read = (model: string, voice: string) =>
      service
        .stream("google", { ...geminiRequest(REPLY), model, voice })
        .pipe(Stream.runCollect, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const parts = yield* read("gemini-2.5-flash-preview-tts", "Umbriel");
    expect(yield* Effect.promise(() => geminiPieceTexts(upstream))).toEqual([FIRST_SENTENCE, REST]);
    // Both pieces play, the second placed after the first in time and in the text.
    const pcm = parts.filter(isPcmPart);
    expect(pcm.map((part) => part.span.start)).toEqual([0, REPLY.indexOf(REST)]);
    expect(pcm[1]!.startSeconds).toBeGreaterThan(0);
    expect(parts.some((part) => part instanceof Uint8Array && part.byteLength > 0)).toBe(true);

    yield* read("", "");
    expect(yield* Effect.promise(() => geminiPieceTexts(upstream))).toEqual([
      FIRST_SENTENCE,
      REST,
      REST,
    ]);
    // Other voices are other audio.
    yield* read("", "Kore");
    // Both pieces are asked for at once, in either order.
    expect((yield* Effect.promise(() => geminiPieceTexts(upstream))).slice(3).toSorted()).toEqual(
      [FIRST_SENTENCE, REST].toSorted(),
    );
  }),
);

it.effect("joins a prewarm still in flight instead of asking Gemini twice", () =>
  Effect.gen(function* () {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let called: () => void = () => {};
    const firstCall = new Promise<void>((resolve) => (called = resolve));
    const asked: string[] = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const { contents } = JSON.parse(await new Response(init?.body).text()) as {
        contents: [{ parts: [{ text: string }] }];
      };
      asked.push(contents[0].parts[0].text);
      if (contents[0].parts[0].text === FIRST_SENTENCE) {
        called();
        await released;
      }
      return geminiAudio();
    });
    const service = yield* makeGeminiSpeech;
    const prewarming = yield* service
      .prewarm("google", geminiRequest(REPLY))
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
    yield* Effect.promise(() => firstCall);
    const reading = yield* service
      .stream("google", geminiRequest(REPLY))
      .pipe(
        Stream.runCollect,
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.forkChild,
      );
    release();
    const parts = yield* Fiber.join(reading);
    expect(yield* Fiber.join(prewarming)).toBe(true);
    // One request per piece: the reading joined the prewarm's first piece.
    expect(asked.toSorted()).toEqual([FIRST_SENTENCE, REST].toSorted());
    expect(parts.filter(isPcmPart).map((part) => part.span.start)).toEqual([
      0,
      REPLY.indexOf(REST),
    ]);
  }),
);

it.effect("does not keep a failed prewarm", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const service = yield* makeGeminiSpeech;
    yield* service
      .prewarm("google", geminiRequest(REPLY))
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    // Prewarming never fails, and a reading after a failed one asks again.
    expect(
      yield* service
        .stream("google", geminiRequest(FIRST_SENTENCE))
        .pipe(Stream.runDrain, Effect.flip, Effect.provideService(FetchHttpClient.Fetch, upstream)),
    ).toMatchObject({ reason: "unavailable" });
    upstream.mockImplementation(async () => geminiAudio());
    yield* service
      .stream("google", geminiRequest(FIRST_SENTENCE))
      .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(upstream.mock.calls.length).toBeGreaterThanOrEqual(2);
  }),
);

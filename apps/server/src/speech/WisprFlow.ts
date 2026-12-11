// @effect-diagnostics nodeBuiltinImport:off - Wispr Flow desktop auth reads session.json and speaks gRPC over node:http2.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { SpeechTranscriptionOptions } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { normalizeSpeechCustomWords, speechRecognitionWords } from "./customWords.ts";

export const WISPR_FLOW_MODEL_ID = "wispr-flow/desktop";

const WISPR_FLOW_HOST = "inference.wisprflow.com";
const WISPR_FLOW_PORT = 443;
const WISPR_FLOW_METHOD = "/flow_api.v1.TranscriptionService/TranscribeStream";
const WISPR_FLOW_CLIENT_VERSION = [1, 6, 606] as const;
const WISPR_FLOW_TIMEOUT = "90 seconds";
const PCM_SAMPLE_RATE = 16_000;

const WritingStyle = {
  CASUAL: 2,
} as const;

const EditingStrength = {
  VERBATIM: 1,
  LIGHT: 2,
} as const;

const LANGUAGE_CODES: Readonly<Record<string, number>> = {
  en: 1,
  zh: 4,
  de: 5,
  es: 6,
  ru: 7,
  ko: 8,
  fr: 9,
  ja: 10,
  pt: 11,
  tr: 12,
  pl: 13,
  ca: 14,
  nl: 15,
  ar: 16,
  sv: 17,
  it: 18,
  id: 19,
  hi: 20,
  fi: 22,
  vi: 23,
  he: 24,
  uk: 25,
  el: 26,
  ms: 27,
  cs: 28,
  ro: 29,
  da: 30,
  hu: 31,
  ta: 32,
  no: 33,
  th: 34,
  ur: 35,
  hr: 36,
  bg: 37,
  lt: 38,
  la: 39,
  mi: 40,
  ml: 41,
  cy: 42,
  sk: 43,
  te: 44,
  fa: 45,
  lv: 46,
  bn: 47,
  sr: 48,
  az: 49,
  sl: 50,
  kn: 51,
  et: 52,
  mk: 53,
  br: 54,
  eu: 55,
  is: 56,
  hy: 57,
  ne: 58,
  mn: 59,
  bs: 60,
  kk: 61,
  sq: 62,
  sw: 63,
  gl: 64,
  mr: 65,
  pa: 66,
  si: 67,
  km: 68,
  sn: 69,
  yo: 70,
  so: 71,
  af: 72,
  oc: 73,
  ka: 74,
  be: 75,
  tg: 76,
  sd: 77,
  gu: 78,
  am: 79,
  yi: 80,
  lo: 81,
  uz: 82,
  fo: 83,
  ht: 84,
  ps: 85,
  tk: 86,
  nn: 87,
  mt: 88,
  sa: 89,
  lb: 90,
  my: 91,
  bo: 92,
  tl: 93,
  mg: 94,
  as: 95,
  tt: 96,
  haw: 97,
  ln: 98,
  ha: 99,
  ba: 100,
  jv: 101,
  su: 102,
  yue: 103,
};

export const WISPR_FLOW_LANGUAGES: readonly string[] = Object.keys(LANGUAGE_CODES);

class WisprFlowError extends Schema.TaggedError<WisprFlowError>()("WisprFlowError", {
  reason: Schema.Literals([
    "not-signed-in",
    "session-expired",
    "protocol-error",
    "transport-error",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-signed-in":
        return "Wispr Flow desktop session not found. Open Wispr Flow and sign in.";
      case "session-expired":
        return "Wispr Flow session expired. Open Wispr Flow to renew your session, then try again.";
      case "protocol-error":
        return "Wispr Flow returned an unexpected transcription response.";
      case "transport-error":
        return "Wispr Flow transcription request failed.";
    }
  }
}

interface WisprFlowSession {
  readonly accessToken: string;
  readonly userId: string;
  readonly expiresAt: number | null;
  readonly provider: "workos" | "supabase";
}

export function defaultWisprFlowSessionPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = NodeOS.homedir(),
): string {
  const override = env.WISPRFLOW_SESSION_PATH?.trim();
  if (override) return override;
  if (platform === "darwin") {
    return NodePath.join(homedir, "Library", "Application Support", "Wispr Flow", "session.json");
  }
  if (platform === "win32" && env.APPDATA) {
    return NodePath.join(env.APPDATA, "Wispr Flow", "session.json");
  }
  return NodePath.join(homedir, ".config", "Wispr Flow", "session.json");
}

function readJwtClaim(token: string, claim: string): unknown {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    return typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)[claim]
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseWisprFlowSession(text: string): WisprFlowSession | undefined {
  let outer: unknown;
  try {
    outer = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof outer !== "object" || outer === null || Array.isArray(outer)) return undefined;
  const doc = outer as Record<string, unknown>;

  const provider = doc.authProviderId;
  if (provider === "workos" || (provider == null && doc.workosSession != null)) {
    const raw = doc.workosSession;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const session = raw as Record<string, unknown>;
    const accessToken = session.accessToken;
    if (typeof accessToken !== "string" || accessToken.length === 0) return undefined;
    const userId =
      (typeof session.userId === "string" && session.userId) ||
      (typeof readJwtClaim(accessToken, "sub") === "string"
        ? (readJwtClaim(accessToken, "sub") as string)
        : "");
    if (!userId) return undefined;
    const rawExp = session.expiresAt ?? readJwtClaim(accessToken, "exp");
    const expiresAt = typeof rawExp === "number" && Number.isFinite(rawExp) ? rawExp : null;
    return { accessToken, userId, expiresAt, provider: "workos" };
  }

  const supabaseKeys = Object.keys(doc).filter(
    (key) => key.startsWith("sb-") && key.endsWith("-auth-token"),
  );
  if (supabaseKeys.length !== 1) return undefined;
  const rawAuth = doc[supabaseKeys[0]!];
  let authObj: unknown = rawAuth;
  if (typeof rawAuth === "string") {
    try {
      authObj = JSON.parse(rawAuth);
    } catch {
      return undefined;
    }
  }
  if (typeof authObj !== "object" || authObj === null || Array.isArray(authObj)) return undefined;
  const auth = authObj as Record<string, unknown>;
  const accessToken = auth.access_token;
  if (typeof accessToken !== "string" || accessToken.length === 0) return undefined;
  const userObj =
    typeof auth.user === "object" && auth.user !== null
      ? (auth.user as Record<string, unknown>)
      : undefined;
  const userId =
    (typeof userObj?.id === "string" && userObj.id) ||
    (typeof readJwtClaim(accessToken, "sub") === "string"
      ? (readJwtClaim(accessToken, "sub") as string)
      : "");
  if (!userId) return undefined;
  const rawExp = auth.expires_at ?? readJwtClaim(accessToken, "exp");
  const expiresAt = typeof rawExp === "number" && Number.isFinite(rawExp) ? rawExp : null;
  return { accessToken, userId, expiresAt, provider: "supabase" };
}

function readWisprFlowSession(sessionPath: string): WisprFlowSession | undefined {
  try {
    return parseWisprFlowSession(NodeFS.readFileSync(sessionPath, "utf8"));
  } catch {
    return undefined;
  }
}

export function isWisprFlowAvailable(sessionPath: string): boolean {
  return readWisprFlowSession(sessionPath) !== undefined;
}

export function encodePcmFloat32ToWav(pcm: Float32Array): Uint8Array {
  const dataSize = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataSize, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, PCM_SAMPLE_RATE, true);
  view.setUint32(28, PCM_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i]!;
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(44 + i * 2, int16, true);
  }
  return bytes;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining > 0x7f) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return new Uint8Array(bytes);
}

function encodeField(number: number, wireType: number, data: Uint8Array): Uint8Array {
  return concatBytes([encodeVarint((number << 3) | wireType), data]);
}

function encodeBytes(number: number, value: Uint8Array): Uint8Array {
  return encodeField(number, 2, concatBytes([encodeVarint(value.byteLength), value]));
}

function encodeString(number: number, value: string): Uint8Array {
  return encodeBytes(number, textEncoder.encode(value));
}

function encodeInt(number: number, value: number): Uint8Array {
  return encodeField(number, 0, encodeVarint(value));
}

function encodeMessage(number: number, value: Uint8Array): Uint8Array {
  return encodeBytes(number, value);
}

function encodeCommit(final: boolean): Uint8Array {
  return encodeInt(4, final ? 1 : 2);
}

export function encodeWisprFlowRequests(input: {
  readonly userId: string;
  readonly wav: Uint8Array;
  readonly languages: readonly number[];
  readonly dictionary: readonly string[];
  readonly removeFillerWords: boolean;
}): readonly [Uint8Array, Uint8Array] {
  const sessionId = NodeCrypto.randomUUID();
  const requestId = NodeCrypto.randomUUID();

  const version = concatBytes(
    WISPR_FLOW_CLIENT_VERSION.map((part, index) => encodeInt(index + 1, part)),
  );
  const client = concatBytes([
    encodeString(1, "Wispr Flow"),
    encodeInt(2, 2),
    encodeMessage(3, version),
  ]);
  const metadata = concatBytes([
    encodeString(1, input.userId),
    encodeString(2, sessionId),
    encodeString(3, requestId),
    encodeInt(4, 1),
    encodeInt(5, 1),
    encodeMessage(6, client),
  ]);

  const prefParts: Uint8Array[] = [encodeMessage(1, new Uint8Array(0))];
  const packedLanguages = concatBytes(input.languages.map(encodeVarint));
  if (packedLanguages.byteLength > 0) {
    prefParts.push(encodeBytes(2, packedLanguages));
  }
  if (input.dictionary.length > 0) {
    const vocabulary = concatBytes(input.dictionary.map((word) => encodeString(1, word)));
    prefParts.push(encodeMessage(3, vocabulary));
  }
  const style = concatBytes([
    encodeMessage(1, encodeInt(1, WritingStyle.CASUAL)),
    encodeMessage(3, encodeInt(1, 0)),
    encodeMessage(4, concatBytes([encodeInt(2, 0), encodeInt(3, 0)])),
    encodeInt(5, input.removeFillerWords ? EditingStrength.LIGHT : EditingStrength.VERBATIM),
  ]);
  prefParts.push(encodeMessage(5, style));

  const initBody = concatBytes([
    encodeMessage(1, metadata),
    encodeMessage(2, concatBytes(prefParts)),
  ]);
  const initRequest = concatBytes([encodeMessage(1, initBody), encodeCommit(false)]);
  const audioRequest = concatBytes([
    encodeMessage(3, encodeMessage(2, encodeBytes(1, input.wav))),
    encodeCommit(true),
  ]);
  return [initRequest, audioRequest];
}

function readVarint(data: Uint8Array, start: number): readonly [number, number] {
  let result = 0;
  let shift = 0;
  let position = start;
  while (position < data.byteLength) {
    const byte = data[position++]!;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [result, position];
    shift += 7;
    if (shift > 56) break;
  }
  throw new WisprFlowError({ reason: "protocol-error" });
}

function* iterFields(data: Uint8Array): Generator<readonly [number, number, Uint8Array | number]> {
  let position = 0;
  while (position < data.byteLength) {
    const [tag, nextPos] = readVarint(data, position);
    position = nextPos;
    const number = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      const [value, afterVal] = readVarint(data, position);
      position = afterVal;
      yield [number, wireType, value];
    } else if (wireType === 2) {
      const [length, afterLen] = readVarint(data, position);
      const end = afterLen + length;
      if (end > data.byteLength) {
        throw new WisprFlowError({ reason: "protocol-error" });
      }
      yield [number, wireType, data.subarray(afterLen, end)];
      position = end;
    } else if (wireType === 5) {
      position += 4;
    } else if (wireType === 1) {
      position += 8;
    } else {
      throw new WisprFlowError({ reason: "protocol-error" });
    }
  }
}

function decodeTextMessage(data: Uint8Array): string {
  for (const [number, wireType, value] of iterFields(data)) {
    if (number === 1 && wireType === 2 && value instanceof Uint8Array) {
      return textDecoder.decode(value);
    }
  }
  return "";
}

function cleanText(text: string): string {
  const withoutReplacement = text.replace(/^\ufffd+/, "").trim();
  return withoutReplacement.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+.*$/, "").trim();
}

interface WisprFlowDecodedTranscript {
  readonly final: string;
  readonly plaintext: string;
  readonly formatted: string;
  readonly html: string;
  readonly raw: string;
}

export function decodeWisprFlowResponses(
  frames: readonly Uint8Array[],
): WisprFlowDecodedTranscript {
  const best: Record<string, string> = {};
  for (const frame of frames) {
    if (frame.byteLength === 0 || frame[0] === 0x22) continue;
    for (const [number, wireType, value] of iterFields(frame)) {
      if (wireType !== 2 || !(value instanceof Uint8Array)) continue;
      if (number === 1) {
        for (const [resultNum, resultType, resultVal] of iterFields(value)) {
          if (resultNum === 1 && resultType === 2 && resultVal instanceof Uint8Array) {
            for (const [textNum, textType, textVal] of iterFields(resultVal)) {
              if (textType === 2 && textVal instanceof Uint8Array) {
                const decoded = textDecoder.decode(textVal);
                if (textNum === 1 && decoded) best.html = decoded;
                else if (textNum === 2 && decoded) best.plaintext = decoded;
              }
            }
          }
        }
      } else if (number === 2) {
        for (const [stateNum, stateType, stateVal] of iterFields(value)) {
          if (stateType === 2 && stateVal instanceof Uint8Array) {
            if (stateNum === 2) {
              const decoded = decodeTextMessage(stateVal);
              if (decoded) best.raw = decoded;
            } else if (stateNum === 3) {
              const decoded = decodeTextMessage(stateVal);
              if (decoded) best.formatted = decoded;
            }
          }
        }
      }
    }
  }
  const plaintext = cleanText(best.plaintext ?? "");
  const formatted = cleanText(best.formatted ?? "");
  const html = cleanText(best.html ?? "");
  const raw = cleanText(best.raw ?? "");
  return {
    final: plaintext || formatted || html || raw,
    plaintext,
    formatted,
    html,
    raw,
  };
}

function frameGrpcMessage(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  frame[0] = 0;
  new DataView(frame.buffer).setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
}

function extractGrpcFrames(buffer: Uint8Array): {
  readonly frames: Uint8Array[];
  readonly remainder: Uint8Array;
} {
  const frames: Uint8Array[] = [];
  let offset = 0;
  while (offset + 5 <= buffer.byteLength) {
    const compressed = buffer[offset]!;
    if (compressed !== 0) {
      throw new WisprFlowError({ reason: "protocol-error" });
    }
    const length = new DataView(buffer.buffer, buffer.byteOffset + offset + 1, 4).getUint32(
      0,
      false,
    );
    if (offset + 5 + length > buffer.byteLength) break;
    frames.push(buffer.subarray(offset + 5, offset + 5 + length));
    offset += 5 + length;
  }
  return { frames, remainder: buffer.subarray(offset) };
}

function sendGrpcStream(
  requests: readonly Uint8Array[],
  accessToken: string,
  signal?: AbortSignal,
): Promise<Uint8Array[]> {
  return new Promise<Uint8Array[]>((resolve, reject) => {
    let settled = false;
    const client = NodeHttp2.connect(`https://${WISPR_FLOW_HOST}:${WISPR_FLOW_PORT}`);
    let req: NodeHttp2.ClientHttp2Stream | undefined;

    const finish = (
      outcome: { ok: true; frames: Uint8Array[] } | { ok: false; error: unknown },
    ) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      try {
        req?.close();
      } catch {
        // Best-effort cleanup.
      }
      try {
        client.close();
      } catch {
        // Best-effort cleanup.
      }
      if (outcome.ok) resolve(outcome.frames);
      else reject(outcome.error);
    };

    const onAbort = () =>
      finish({ ok: false, error: new WisprFlowError({ reason: "transport-error" }) });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("error", (cause) =>
      finish({ ok: false, error: new WisprFlowError({ reason: "transport-error", cause }) }),
    );

    req = client.request({
      ":method": "POST",
      ":path": WISPR_FLOW_METHOD,
      "content-type": "application/grpc",
      te: "trailers",
      authorization: `Bearer ${accessToken}`,
      "flow-debug": "false",
      "disable-formatting": "false",
    });

    let httpStatus: number | undefined;
    let grpcStatus: string | undefined;
    let grpcMessage: string | undefined;
    let pending: Uint8Array = new Uint8Array(0);
    const allFrames: Uint8Array[] = [];

    req.on("response", (headers) => {
      const status = headers[":status"];
      httpStatus = typeof status === "number" ? status : Number(status);
      if (headers["grpc-status"] !== undefined) {
        grpcStatus = String(headers["grpc-status"]);
      }
      if (headers["grpc-message"] !== undefined) {
        grpcMessage = String(headers["grpc-message"]);
      }
    });

    req.on("trailers", (headers) => {
      if (headers["grpc-status"] !== undefined) {
        grpcStatus = String(headers["grpc-status"]);
      }
      if (headers["grpc-message"] !== undefined) {
        grpcMessage = String(headers["grpc-message"]);
      }
    });

    req.on("data", (chunk: Buffer) => {
      try {
        const combined =
          pending.byteLength > 0 ? concatBytes([pending, chunk]) : new Uint8Array(chunk);
        const extracted = extractGrpcFrames(combined);
        allFrames.push(...extracted.frames);
        pending = extracted.remainder;
      } catch (error) {
        finish({ ok: false, error });
      }
    });

    req.on("error", (cause) =>
      finish({ ok: false, error: new WisprFlowError({ reason: "transport-error", cause }) }),
    );

    req.on("end", () => {
      if (httpStatus !== undefined && httpStatus !== 200) {
        const reason =
          httpStatus === 401 || httpStatus === 403 ? "session-expired" : "transport-error";
        finish({
          ok: false,
          error: new WisprFlowError({
            reason,
            cause: new Error(`HTTP ${httpStatus}`),
          }),
        });
        return;
      }
      if (grpcStatus !== undefined && grpcStatus !== "0") {
        // gRPC status 16 = UNAUTHENTICATED.
        const reason = grpcStatus === "16" ? "session-expired" : "transport-error";
        finish({
          ok: false,
          error: new WisprFlowError({
            reason,
            cause: new Error(`gRPC status ${grpcStatus}${grpcMessage ? `: ${grpcMessage}` : ""}`),
          }),
        });
        return;
      }
      finish({ ok: true, frames: allFrames });
    });

    for (const message of requests) {
      req.write(frameGrpcMessage(message));
    }
    req.end();
  });
}

function resolveWisprLanguages(language: string): readonly number[] {
  if (language === "auto") return [];
  const code = LANGUAGE_CODES[language.toLowerCase()];
  return code !== undefined ? [code] : [];
}

const isWisprFlowError = Schema.is(WisprFlowError);

export const transcribeWithWisprFlow = Effect.fn("WisprFlow.transcribe")(function* (
  pcm: Float32Array,
  options: SpeechTranscriptionOptions,
  sessionPath: string,
) {
  const session = readWisprFlowSession(sessionPath);
  if (!session) return yield* new WisprFlowError({ reason: "not-signed-in" });
  const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
  if (session.expiresAt !== null && nowSeconds >= session.expiresAt) {
    return yield* new WisprFlowError({ reason: "session-expired" });
  }
  const wav = encodePcmFloat32ToWav(pcm);
  const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
  const recognitionWords = speechRecognitionWords(
    options.speechHints,
    dictionary.map(({ term }) => term),
  );
  const requests = encodeWisprFlowRequests({
    userId: session.userId,
    wav,
    languages: resolveWisprLanguages(options.speechLanguage),
    dictionary: recognitionWords,
    removeFillerWords: options.speechRemoveFillerWords,
  });
  const frames = yield* Effect.tryPromise({
    try: (signal) => sendGrpcStream(requests, session.accessToken, signal),
    catch: (cause) =>
      isWisprFlowError(cause) ? cause : new WisprFlowError({ reason: "transport-error", cause }),
  }).pipe(
    Effect.timeout(WISPR_FLOW_TIMEOUT),
    Effect.catchTags({
      TimeoutError: (cause) =>
        Effect.fail(new WisprFlowError({ reason: "transport-error", cause })),
    }),
  );
  const decoded = yield* Effect.try({
    try: () => decodeWisprFlowResponses(frames),
    catch: (cause) =>
      isWisprFlowError(cause) ? cause : new WisprFlowError({ reason: "protocol-error", cause }),
  });
  return decoded.final;
});

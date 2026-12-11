import { describe, expect, it } from "vite-plus/test";
import {
  decodeWisprFlowResponses,
  encodePcmFloat32ToInt16,
  encodePcmFloat32ToWav,
  encodeWisprFlowPcmChunkRequest,
  encodeWisprFlowRequests,
  parseWisprFlowSession,
} from "./WisprFlow.ts";

describe("WisprFlow", () => {
  it("parses WorkOS desktop sessions", () => {
    const session = parseWisprFlowSession(
      JSON.stringify({
        authProviderId: "workos",
        workosSession: {
          accessToken: "token-123",
          userId: "user-456",
          expiresAt: 2_000_000_000,
        },
      }),
    );
    expect(session).toEqual({
      accessToken: "token-123",
      userId: "user-456",
      expiresAt: 2_000_000_000,
      provider: "workos",
    });
  });

  it("parses Supabase JSON-string desktop sessions", () => {
    const session = parseWisprFlowSession(
      JSON.stringify({
        "sb-example-auth-token": JSON.stringify({
          access_token: "sb-token",
          expires_at: 2_000_000_000,
          user: { id: "sb-user" },
        }),
      }),
    );
    expect(session).toEqual({
      accessToken: "sb-token",
      userId: "sb-user",
      expiresAt: 2_000_000_000,
      provider: "supabase",
    });
  });

  it("returns undefined for invalid or missing sessions", () => {
    expect(parseWisprFlowSession("not json")).toBeUndefined();
    expect(parseWisprFlowSession("{}")).toBeUndefined();
    expect(parseWisprFlowSession(JSON.stringify({ authProviderId: "workos" }))).toBeUndefined();
  });

  it("encodes 16 kHz mono Float32 PCM to a valid PCM16 WAV buffer", () => {
    const wav = encodePcmFloat32ToWav(new Float32Array([-1, 0, 1]));
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect(view.getInt16(44, true)).toBe(-32768);
    expect(view.getInt16(46, true)).toBe(0);
    expect(view.getInt16(48, true)).toBe(32767);
  });

  it("encodes init and audio requests and decodes response frames", () => {
    const [initReq, audioReq] = encodeWisprFlowRequests({
      userId: "user-1",
      wav: new Uint8Array([1, 2, 3, 4]),
      languages: [1],
      dictionary: ["T3 Code"],
      removeFillerWords: true,
    });
    expect(initReq.byteLength).toBeGreaterThan(0);
    expect(audioReq.byteLength).toBeGreaterThan(0);

    // Response frame: field 1 -> field 1 -> field 2 ("Hello world.")
    const textBytes = new TextEncoder().encode("Hello world.");
    const innerText = new Uint8Array([0x12, textBytes.byteLength, ...textBytes]);
    const innerResult = new Uint8Array([0x0a, innerText.byteLength, ...innerText]);
    const outer = new Uint8Array([0x0a, innerResult.byteLength, ...innerResult]);
    const heartbeat = new Uint8Array([0x22, 0x00]);

    const decoded = decodeWisprFlowResponses([heartbeat, outer]);
    expect(decoded.final).toBe("Hello world.");
    expect(decoded.plaintext).toBe("Hello world.");
  });

  it("encodes streaming PCM16 chunk requests with intermediate and final commits", () => {
    const pcm16 = encodePcmFloat32ToInt16(new Float32Array([-1, 0, 0.5]));
    expect(pcm16.byteLength).toBe(6);
    const chunk = encodeWisprFlowPcmChunkRequest(pcm16, false);
    const finalChunk = encodeWisprFlowPcmChunkRequest(new Uint8Array(0), true);
    expect(chunk.at(-2)).toBe(0x20); // field 4 varint tag
    expect(chunk.at(-1)).toBe(2); // non-final commit
    expect(finalChunk.at(-2)).toBe(0x20);
    expect(finalChunk.at(-1)).toBe(1); // final commit
  });
});

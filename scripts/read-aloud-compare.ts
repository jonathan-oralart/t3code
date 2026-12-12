#!/usr/bin/env node
/* oxlint-disable effecttsgo/global-console, effecttsgo/node-builtin-import -- Standalone offline CLI script. */
/**
 * Offline diagnostic & ground-truth comparison tool for read-aloud debug bundles.
 * Usage: node scripts/read-aloud-compare.ts <bundle-dir> [--reference <whisper.json>] [--whisper] [--no-html]
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface PieceDebug {
  readonly index: number;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly textPreview: string;
  readonly startSeconds: number;
  readonly pcmDurationSeconds: number;
  readonly mp3DurationSeconds?: number;
  readonly expectedWords: number;
  readonly alignedWords: number;
  readonly totalWords: number;
  readonly mode: string;
  readonly alignMs: number;
}

interface ServerWord {
  readonly index: number;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
}

interface BundleJson {
  readonly capturedAt: string;
  readonly token: string;
  readonly note: string | null;
  readonly flaggedSeconds: number | null;
  readonly request: {
    readonly text: string;
    readonly model: string;
    readonly voice: string;
    readonly speed: number;
    readonly language: string;
    readonly from?: number;
  };
  readonly serverDebug: {
    readonly provider: string;
    readonly model: string;
    readonly voice: string;
    readonly language: string;
    readonly alignerState: string;
    readonly totalTextLength: number;
    readonly leadFrom: number;
    readonly leadCutSeconds: number;
    readonly pcmRate?: number;
    readonly pcmDurationSeconds: number;
    readonly mp3DurationSeconds: number;
    readonly pieces: ReadonlyArray<PieceDebug>;
  };
  readonly serverWords: ReadonlyArray<ServerWord>;
  readonly clientSnapshot?: {
    readonly playback?: {
      readonly clock?: {
        readonly seconds: number;
        readonly rate: number;
        readonly playing: boolean;
      };
      readonly opensAt?: number;
      readonly estimated?: boolean;
      readonly words?: ReadonlyArray<{
        readonly start: number;
        readonly end: number;
        readonly startSeconds: number;
        readonly endSeconds: number;
      }>;
    } | null;
    readonly domHighlight?: {
      readonly strategy?: string;
      readonly requestedCue?: { readonly text: string; readonly occurrence: number } | null;
      readonly matchedWordText?: string | null;
      readonly wordMatched?: boolean;
      readonly blockRangeFallback?: boolean;
      readonly matchedBlockPreview?: string | null;
    } | null;
  } | null;
}

interface RefWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

interface AlignedComparisonRow {
  readonly index: number;
  readonly pieceIndex: number | null;
  readonly text: string;
  readonly t3Start: number;
  readonly t3End: number;
  readonly refWord: string | null;
  readonly refStart: number | null;
  readonly refEnd: number | null;
  readonly driftMs: number | null;
}

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_RATES = [44100, 48000, 32000];

function measureMp3DurationSeconds(bytes: Uint8Array): { seconds: number; frames: number } {
  let at =
    bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10
      ? 10 + ((bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!)
      : 0;
  let seconds = 0;
  let frames = 0;
  while (at + 4 <= bytes.length) {
    const sync = bytes[at];
    const flags = bytes[at + 1];
    const info = bytes[at + 2];
    if (sync !== 0xff || flags === undefined || info === undefined || (flags & 0xe0) !== 0xe0) {
      at++;
      continue;
    }
    const version = (flags >> 3) & 3;
    if (version === 1 || ((flags >> 1) & 3) !== 1) {
      at++;
      continue;
    }
    const mpeg1 = version === 3;
    const kbps = (mpeg1 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[info >> 4];
    const base = MPEG1_RATES[(info >> 2) & 3];
    if (!kbps || base === undefined) {
      at++;
      continue;
    }
    const rate = mpeg1 ? base : version === 2 ? base / 2 : base / 4;
    const samples = mpeg1 ? 1152 : 576;
    const length = Math.floor(((samples / 8) * kbps * 1000) / rate) + ((info >> 1) & 1);
    if (at + length > bytes.length) break;
    seconds += samples / rate;
    frames++;
    at += length;
  }
  return { seconds, frames };
}

function measureWavDurationSeconds(
  bytes: Uint8Array,
): { seconds: number; sampleRate: number } | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleRate = view.getUint32(24, true);
  const channels = view.getUint16(22, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataBytes = bytes.byteLength - 44;
  if (!sampleRate || !channels || !bitsPerSample) return null;
  const bytesPerSecond = sampleRate * channels * (bitsPerSample / 8);
  return { seconds: dataBytes / bytesPerSecond, sampleRate };
}

function normalizeToken(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function parseReferenceJson(raw: unknown): RefWord[] {
  if (Array.isArray(raw)) {
    return raw
      .filter(
        (entry): entry is { word?: string; text?: string; start: number; end: number } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).start === "number" &&
          typeof (entry as Record<string, unknown>).end === "number",
      )
      .map((entry) => ({
        word: String(entry.word ?? entry.text ?? "").trim(),
        start: entry.start,
        end: entry.end,
      }))
      .filter((entry) => entry.word.length > 0);
  }
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.words)) return parseReferenceJson(obj.words);
    if (Array.isArray(obj.segments)) {
      const out: RefWord[] = [];
      for (const segment of obj.segments) {
        if (
          typeof segment === "object" &&
          segment !== null &&
          Array.isArray((segment as Record<string, unknown>).words)
        ) {
          out.push(...parseReferenceJson((segment as Record<string, unknown>).words));
        }
      }
      return out;
    }
  }
  return [];
}

function tryRunLocalWhisper(bundleDir: string, audioPath: string): string | null {
  const candidates: ReadonlyArray<{
    readonly bin: string;
    readonly run: () => string;
  }> = [
    {
      bin: "mlx_whisper",
      run: () => {
        NodeChildProcess.execFileSync(
          "mlx_whisper",
          [
            audioPath,
            "--word-timestamps",
            "True",
            "--output-format",
            "json",
            "--output-dir",
            bundleDir,
          ],
          { stdio: "inherit" },
        );
        return NodePath.join(
          bundleDir,
          `${NodePath.basename(audioPath, NodePath.extname(audioPath))}.json`,
        );
      },
    },
    {
      bin: "whisper",
      run: () => {
        NodeChildProcess.execFileSync(
          "whisper",
          [
            audioPath,
            "--word_timestamps",
            "True",
            "--output_format",
            "json",
            "--output_dir",
            bundleDir,
          ],
          { stdio: "inherit" },
        );
        return NodePath.join(
          bundleDir,
          `${NodePath.basename(audioPath, NodePath.extname(audioPath))}.json`,
        );
      },
    },
  ];
  for (const candidate of candidates) {
    try {
      NodeChildProcess.execFileSync("which", [candidate.bin], { stdio: "ignore" });
    } catch {
      continue;
    }
    console.log(
      `Running ${candidate.bin} on ${NodePath.basename(audioPath)} for ground-truth word timings...`,
    );
    const outputJson = candidate.run();
    if (NodeFS.existsSync(outputJson)) return outputJson;
  }
  return null;
}

/**
 * Monotonic greedy-window alignment of T3 words against reference words by normalized token.
 */
function alignToReference(
  t3Words: ReadonlyArray<ServerWord>,
  pieces: ReadonlyArray<PieceDebug>,
  refWords: ReadonlyArray<RefWord>,
): AlignedComparisonRow[] {
  let refCursor = 0;
  return t3Words.map((word) => {
    const piece =
      pieces.find((entry) => word.start >= entry.spanStart && word.end <= entry.spanEnd) ?? null;
    const key = normalizeToken(word.text);
    let matched: RefWord | null = null;
    if (key && refWords.length > 0) {
      const lookahead = Math.min(refWords.length, refCursor + 10);
      for (let at = refCursor; at < lookahead; at++) {
        if (normalizeToken(refWords[at]!.word) === key) {
          matched = refWords[at]!;
          refCursor = at + 1;
          break;
        }
      }
    }
    const driftMs = matched ? Math.round((word.startSeconds - matched.start) * 1000) : null;
    return {
      index: word.index,
      pieceIndex: piece?.index ?? null,
      text: word.text,
      t3Start: word.startSeconds,
      t3End: word.endSeconds,
      refWord: matched?.word ?? null,
      refStart: matched?.start ?? null,
      refEnd: matched?.end ?? null,
      driftMs,
    };
  });
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function buildHtmlReport(
  bundle: BundleJson,
  rows: ReadonlyArray<AlignedComparisonRow>,
  hasMp3: boolean,
  hasWav: boolean,
  summary: {
    readonly wavSeconds: number | null;
    readonly mp3Seconds: number | null;
    readonly medianDriftMs: number | null;
    readonly p95AbsDriftMs: number | null;
    readonly maxAbsDriftMs: number | null;
  },
) {
  const driftPoints = rows.filter((row) => row.driftMs !== null);
  const maxTime = Math.max(
    1,
    bundle.serverDebug.mp3DurationSeconds,
    bundle.serverDebug.pcmDurationSeconds,
    rows.at(-1)?.t3End ?? 1,
  );
  const maxAbsDrift = Math.max(250, ...driftPoints.map((row) => Math.abs(row.driftMs ?? 0)));
  const chartWidth = 860;
  const chartHeight = 180;
  const xFor = (sec: number) => (sec / maxTime) * chartWidth;
  const yForDrift = (ms: number) => chartHeight / 2 - (ms / maxAbsDrift) * (chartHeight / 2 - 16);

  const svgPieces = bundle.serverDebug.pieces
    .map(
      (piece) =>
        `<line x1="${xFor(piece.startSeconds).toFixed(1)}" y1="0" x2="${xFor(piece.startSeconds).toFixed(1)}" y2="${chartHeight}" stroke="${piece.mode === "aligned" ? "#3f3f46" : "#f59e0b"}" stroke-dasharray="4 3" />` +
        `<text x="${(xFor(piece.startSeconds) + 4).toFixed(1)}" y="12" fill="#a1a1aa" font-size="10">P${piece.index} (${escapeHtml(piece.mode)})</text>`,
    )
    .join("");
  const svgFlag =
    bundle.flaggedSeconds !== null
      ? `<line x1="${xFor(bundle.flaggedSeconds).toFixed(1)}" y1="0" x2="${xFor(bundle.flaggedSeconds).toFixed(1)}" y2="${chartHeight}" stroke="#ef4444" stroke-width="2" />` +
        `<text x="${(xFor(bundle.flaggedSeconds) + 4).toFixed(1)}" y="${chartHeight - 6}" fill="#fca5a5" font-size="10">flagged @ ${bundle.flaggedSeconds.toFixed(2)}s</text>`
      : "";
  const svgPath =
    driftPoints.length > 1
      ? `<polyline fill="none" stroke="#34d399" stroke-width="1.75" points="${driftPoints
          .map((row) => `${xFor(row.t3Start).toFixed(1)},${yForDrift(row.driftMs!).toFixed(1)}`)
          .join(" ")}" />`
      : "";

  const audioSrc = hasMp3 ? "./audio.mp3" : hasWav ? "./audio.wav" : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Read Aloud Debug Report — ${escapeHtml(bundle.capturedAt)}</title>
<style>
  body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #09090b; color: #e4e4e7; margin: 24px; font-size: 12px; }
  h1 { font-size: 16px; margin: 0 0 8px; }
  .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; margin: 12px 0; }
  .card { background: #18181b; border: 1px solid #27272a; border-radius: 8px; padding: 10px 12px; }
  .muted { color: #a1a1aa; }
  .warn { color: #fbbf24; }
  .err { color: #f87171; }
  .ok { color: #34d399; }
  audio { width: 100%; margin: 12px 0; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #27272a; }
  th { color: #a1a1aa; position: sticky; top: 0; background: #09090b; }
  tr.active { background: rgba(16, 185, 129, 0.22); }
  tr.flagged { outline: 1px solid #ef4444; }
  tr:hover { background: #18181b; cursor: pointer; }
  svg { width: 100%; height: auto; background: #18181b; border: 1px solid #27272a; border-radius: 8px; }
</style>
</head>
<body>
  <h1>Read Aloud Sync Debug Report</h1>
  <div class="muted">Captured ${escapeHtml(bundle.capturedAt)} · token ${escapeHtml(bundle.token)}</div>
  ${bundle.note ? `<div class="card" style="margin-top:10px;border-color:#b45309"><strong>Note:</strong> ${escapeHtml(bundle.note)}</div>` : ""}

  <div class="meta">
    <div class="card">
      <div class="muted">Provider / Voice</div>
      <div>${escapeHtml(bundle.serverDebug.provider)} / ${escapeHtml(bundle.serverDebug.voice || bundle.serverDebug.model || "default")}</div>
      <div class="muted">Aligner: <span class="${bundle.serverDebug.alignerState === "installed" ? "ok" : "err"}">${escapeHtml(bundle.serverDebug.alignerState)}</span></div>
    </div>
    <div class="card">
      <div class="muted">Audio Durations</div>
      <div>WAV: ${summary.wavSeconds !== null ? `${summary.wavSeconds.toFixed(3)}s` : "—"} · MP3: ${summary.mp3Seconds !== null ? `${summary.mp3Seconds.toFixed(3)}s` : "—"}</div>
      <div class="muted">Server PCM/MP3: ${bundle.serverDebug.pcmDurationSeconds.toFixed(3)}s / ${bundle.serverDebug.mp3DurationSeconds.toFixed(3)}s</div>
    </div>
    <div class="card">
      <div class="muted">Reference Drift (T3 − Ref)</div>
      <div>median: ${summary.medianDriftMs !== null ? `${summary.medianDriftMs}ms` : "no ref"} · p95 |Δ|: ${summary.p95AbsDriftMs !== null ? `${summary.p95AbsDriftMs}ms` : "—"}</div>
      <div class="muted">max |Δ|: ${summary.maxAbsDriftMs !== null ? `${summary.maxAbsDriftMs}ms` : "—"}</div>
    </div>
    <div class="card">
      <div class="muted">DOM Highlight at Capture</div>
      <div>strategy: ${escapeHtml(bundle.clientSnapshot?.domHighlight?.strategy ?? "—")}</div>
      <div class="muted">cue → dom: ${escapeHtml(bundle.clientSnapshot?.domHighlight?.requestedCue?.text ?? "—")} → ${escapeHtml(bundle.clientSnapshot?.domHighlight?.matchedWordText ?? "none")}</div>
    </div>
  </div>

  ${audioSrc ? `<audio id="player" controls src="${audioSrc}"></audio>` : ""}

  <svg viewBox="0 0 ${chartWidth} ${chartHeight}">
    <line x1="0" y1="${chartHeight / 2}" x2="${chartWidth}" y2="${chartHeight / 2}" stroke="#27272a" />
    ${svgPieces}
    ${svgFlag}
    ${svgPath}
  </svg>

  <table>
    <thead>
      <tr><th>#</th><th>Piece</th><th>Word</th><th>T3 Start–End</th><th>Ref Word</th><th>Ref Start–End</th><th>Drift (T3−Ref)</th></tr>
    </thead>
    <tbody id="rows">
      ${rows
        .map((row) => {
          const isFlagged =
            bundle.flaggedSeconds !== null &&
            row.t3Start <= bundle.flaggedSeconds &&
            bundle.flaggedSeconds <= row.t3End;
          const driftClass =
            row.driftMs === null
              ? "muted"
              : Math.abs(row.driftMs) > 250
                ? "err"
                : Math.abs(row.driftMs) > 120
                  ? "warn"
                  : "ok";
          return `<tr data-start="${row.t3Start}" data-end="${row.t3End}" class="${isFlagged ? "flagged" : ""}">
            <td>${row.index}</td>
            <td>${row.pieceIndex !== null ? `P${row.pieceIndex}` : "—"}</td>
            <td>${escapeHtml(row.text)}</td>
            <td>${row.t3Start.toFixed(3)}–${row.t3End.toFixed(3)}s</td>
            <td>${escapeHtml(row.refWord ?? "—")}</td>
            <td>${row.refStart !== null && row.refEnd !== null ? `${row.refStart.toFixed(3)}–${row.refEnd.toFixed(3)}s` : "—"}</td>
            <td class="${driftClass}">${row.driftMs !== null ? `${row.driftMs >= 0 ? "+" : ""}${row.driftMs}ms` : "—"}</td>
          </tr>`;
        })
        .join("")}
    </tbody>
  </table>

  <script>
    const player = document.getElementById("player");
    const trs = [...document.querySelectorAll("#rows tr")];
    for (const tr of trs) {
      tr.addEventListener("click", () => {
        if (!player) return;
        player.currentTime = Number(tr.dataset.start || 0);
        player.play().catch(() => {});
      });
    }
    if (player) {
      const update = () => {
        const t = player.currentTime;
        for (const tr of trs) {
          const start = Number(tr.dataset.start);
          const end = Number(tr.dataset.end);
          tr.classList.toggle("active", t >= start && t <= end);
        }
      };
      player.addEventListener("timeupdate", update);
    }
  </script>
</body>
</html>`;
}

function main() {
  const args = process.argv.slice(2);
  const bundleDir = args.find((arg) => !arg.startsWith("--"));
  if (!bundleDir) {
    console.error(
      "Usage: node scripts/read-aloud-compare.ts <bundle-dir> [--reference <whisper.json>] [--whisper] [--no-html]",
    );
    process.exit(1);
  }
  const resolvedDir = NodePath.resolve(bundleDir);
  const bundlePath = NodePath.join(resolvedDir, "bundle.json");
  if (!NodeFS.existsSync(bundlePath)) {
    console.error(`Missing bundle.json in ${resolvedDir}`);
    process.exit(1);
  }

  const bundle = JSON.parse(NodeFS.readFileSync(bundlePath, "utf8")) as BundleJson;
  const mp3Path = NodePath.join(resolvedDir, "audio.mp3");
  const wavPath = NodePath.join(resolvedDir, "audio.wav");
  const hasMp3 = NodeFS.existsSync(mp3Path);
  const hasWav = NodeFS.existsSync(wavPath);
  const mp3Stats = hasMp3 ? measureMp3DurationSeconds(NodeFS.readFileSync(mp3Path)) : null;
  const wavStats = hasWav ? measureWavDurationSeconds(NodeFS.readFileSync(wavPath)) : null;

  console.log("=== Read Aloud Sync Bundle ===");
  console.log(`Captured:   ${bundle.capturedAt}`);
  console.log(
    `Provider:   ${bundle.serverDebug.provider} (model=${bundle.serverDebug.model || "default"}, voice=${bundle.serverDebug.voice || "default"})`,
  );
  console.log(`Aligner:    ${bundle.serverDebug.alignerState}`);
  if (bundle.clientSnapshot?.playback?.estimated) {
    console.log("WARNING:    Client fell back to linear estimateWordTimings!");
  }
  if (bundle.note) console.log(`Note:       ${bundle.note}`);
  if (bundle.flaggedSeconds !== null) {
    console.log(`Flagged at: ${bundle.flaggedSeconds.toFixed(3)}s`);
  }
  console.log(
    `Durations:  serverPCM=${bundle.serverDebug.pcmDurationSeconds.toFixed(3)}s  serverMP3=${bundle.serverDebug.mp3DurationSeconds.toFixed(3)}s  fileWAV=${wavStats ? wavStats.seconds.toFixed(3) + "s" : "n/a"}  fileMP3=${mp3Stats ? mp3Stats.seconds.toFixed(3) + "s (" + mp3Stats.frames + " frames)" : "n/a"}`,
  );
  if (wavStats && mp3Stats) {
    const deltaMs = Math.round((mp3Stats.seconds - wavStats.seconds) * 1000);
    console.log(`MP3 - WAV:  ${deltaMs >= 0 ? "+" : ""}${deltaMs}ms`);
  }

  console.log("\n=== Pieces ===");
  for (const piece of bundle.serverDebug.pieces) {
    const flag = piece.mode !== "aligned" && piece.mode !== "provider" ? " <-- FALLBACK" : "";
    console.log(
      `  P${piece.index} [${piece.mode}] @${piece.startSeconds.toFixed(3)}s pcm=${piece.pcmDurationSeconds.toFixed(3)}s words=${piece.alignedWords}/${piece.expectedWords} (total ${piece.totalWords}) align=${piece.alignMs}ms${flag}`,
    );
  }

  if (bundle.flaggedSeconds !== null) {
    const flagged = bundle.flaggedSeconds;
    console.log(`\n=== Words around flagged ${flagged.toFixed(3)}s (±4s) ===`);
    for (const word of bundle.serverWords) {
      if (word.endSeconds >= flagged - 4 && word.startSeconds <= flagged + 4) {
        const marker =
          word.startSeconds <= flagged && flagged <= word.endSeconds ? " <== FLAGGED" : "";
        console.log(
          `  #${String(word.index).padStart(3)} ${word.startSeconds.toFixed(3)}–${word.endSeconds.toFixed(3)}s  ${word.text}${marker}`,
        );
      }
    }
  }

  const refFlagIndex = args.indexOf("--reference");
  let refPath = refFlagIndex !== -1 ? args[refFlagIndex + 1] : undefined;
  if (!refPath && args.includes("--whisper")) {
    const audioForWhisper = hasWav ? wavPath : hasMp3 ? mp3Path : null;
    if (!audioForWhisper) {
      console.error("Cannot run --whisper: no audio.wav or audio.mp3 in bundle.");
    } else {
      refPath = tryRunLocalWhisper(resolvedDir, audioForWhisper) ?? undefined;
      if (!refPath) {
        console.warn(
          "No local mlx_whisper or whisper binary found in PATH; skipping reference alignment.",
        );
      }
    }
  }

  const refWords =
    refPath && NodeFS.existsSync(refPath)
      ? parseReferenceJson(JSON.parse(NodeFS.readFileSync(refPath, "utf8")))
      : [];
  const rows = alignToReference(bundle.serverWords, bundle.serverDebug.pieces, refWords);

  const drifts = rows.map((row) => row.driftMs).filter((value): value is number => value !== null);
  const sortedDrifts = [...drifts].toSorted((a, b) => a - b);
  const absDrifts = drifts.map((value) => Math.abs(value)).toSorted((a, b) => a - b);
  const medianDriftMs =
    sortedDrifts.length > 0 ? sortedDrifts[Math.floor(sortedDrifts.length / 2)]! : null;
  const p95AbsDriftMs =
    absDrifts.length > 0
      ? absDrifts[Math.min(absDrifts.length - 1, Math.floor(absDrifts.length * 0.95))]!
      : null;
  const maxAbsDriftMs = absDrifts.length > 0 ? absDrifts.at(-1)! : null;

  if (drifts.length > 0) {
    console.log(`\n=== Reference Comparison (${drifts.length}/${rows.length} words matched) ===`);
    console.log(`  median drift (T3 - Ref): ${medianDriftMs}ms`);
    console.log(`  p95 |drift|:             ${p95AbsDriftMs}ms`);
    console.log(`  max |drift|:             ${maxAbsDriftMs}ms`);
  }

  if (!args.includes("--no-html")) {
    const reportPath = NodePath.join(resolvedDir, "report.html");
    NodeFS.writeFileSync(
      reportPath,
      buildHtmlReport(bundle, rows, hasMp3, hasWav, {
        wavSeconds: wavStats?.seconds ?? null,
        mp3Seconds: mp3Stats?.seconds ?? null,
        medianDriftMs,
        p95AbsDriftMs,
        maxAbsDriftMs,
      }),
      "utf8",
    );
    console.log(`\nWrote interactive report: ${reportPath}`);
  }
}

main();

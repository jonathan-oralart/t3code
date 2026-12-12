// oxlint-disable t3code/no-untranslated-copy -- Developer debug HUD telemetry.
import {
  BugIcon,
  CameraIcon,
  CheckIcon,
  CopyIcon,
  GripHorizontalIcon,
  PauseIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  isReadAloudDebugHudOpen,
  readAloudController,
  setReadAloudDebugHudOpen,
  subscribeReadAloudDebugHud,
} from "../../speech/readAloud";
import { getReadAloudHighlightDebug } from "../../speech/readAloudHighlight";

function formatSeconds(value: number | undefined) {
  return value === undefined || !Number.isFinite(value) ? "-" : `${value.toFixed(3)}s`;
}

function formatMs(seconds: number) {
  const ms = Math.round(seconds * 1000);
  return `${ms >= 0 ? "+" : ""}${ms}ms`;
}

export function ReadAloudDebugHud() {
  const open = useSyncExternalStore(subscribeReadAloudDebugHud, isReadAloudDebugHudOpen);
  if (!open) return null;
  return <ReadAloudDebugHudPanel />;
}

function readTelemetry() {
  return {
    snapshot: readAloudController.getDebugSnapshot(),
    domDebug: getReadAloudHighlightDebug(),
  };
}

function ReadAloudDebugHudPanel() {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const [telemetry, setTelemetry] = useState(readTelemetry);
  const [note, setNote] = useState("");
  const [dumping, setDumping] = useState(false);
  const [dumpResult, setDumpResult] = useState<{
    readonly dir?: string;
    readonly files?: ReadonlyArray<string>;
    readonly error?: string;
    readonly copied?: boolean;
  } | null>(null);
  const [position, setPosition] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    readonly pointerId: number;
    readonly offsetX: number;
    readonly offsetY: number;
  } | null>(null);

  const active =
    state.status === "playing" || state.status === "loading" || state.status === "paused";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mirrors imperative read-aloud clock and DOM highlight telemetry into the floating HUD.
  useEffect(() => {
    const sync = () => setTelemetry(readTelemetry());
    sync();
    const unsubState = readAloudController.subscribe(sync);
    const unsubHighlight = readAloudController.subscribeHighlight(sync);
    if (!active) {
      return () => {
        unsubState();
        unsubHighlight();
      };
    }
    const id = window.setInterval(sync, 100);
    return () => {
      window.clearInterval(id);
      unsubState();
      unsubHighlight();
    };
  }, [active]);

  const { snapshot, domDebug } = telemetry;
  const playback = snapshot.playback;
  const serverDebug = playback?.serverDebug ?? null;
  const words = playback?.words ?? [];
  const currentIndex = playback?.currentIndex ?? -1;
  const clockSeconds = playback?.clock.seconds;
  const speechText = snapshot.reading?.speechText ?? "";
  const chunkText = speechText.slice(snapshot.chunkStart, snapshot.chunkEnd);

  const activeWord = currentIndex >= 0 ? words[currentIndex] : undefined;
  const activePiece =
    activeWord && serverDebug
      ? (serverDebug.pieces.find(
          (piece) => activeWord.start >= piece.spanStart && activeWord.end <= piece.spanEnd,
        ) ?? null)
      : null;

  const timingBadge = (() => {
    if (!playback) return { label: "idle", tone: "bg-muted text-muted-foreground border-border" };
    if (playback.estimated)
      return {
        label: "client estimate",
        tone: "bg-destructive/15 text-destructive border-destructive/40",
      };
    if (serverDebug?.alignerState === "provider-native")
      return {
        label: "provider timings",
        tone: "bg-info/15 text-info border-info/40",
      };
    if (serverDebug?.alignerState === "not-installed")
      return {
        label: "aligner not installed",
        tone: "bg-destructive/15 text-destructive border-destructive/40",
      };
    if (activePiece && activePiece.mode !== "aligned")
      return {
        label: `piece ${activePiece.mode}`,
        tone: "bg-warning/15 text-warning border-warning/40",
      };
    if (words.length === 0)
      return {
        label: playback.timingsDone ? "no timings" : "waiting for timings",
        tone: "bg-muted text-muted-foreground border-border",
      };
    return {
      label: "MMS aligned",
      tone: "bg-success/15 text-success border-success/40",
    };
  })();

  const windowStart = Math.max(0, (currentIndex >= 0 ? currentIndex : 0) - 2);
  const windowEnd = Math.min(words.length, windowStart + 5);
  const wordWindow = words.slice(windowStart, windowEnd);

  const pcmVsMp3Delta =
    serverDebug && serverDebug.pcmDurationSeconds > 0 && serverDebug.mp3DurationSeconds > 0
      ? serverDebug.mp3DurationSeconds - serverDebug.pcmDurationSeconds
      : null;

  const handleDump = async (pauseFirst: boolean) => {
    if (dumping) return;
    if (pauseFirst && state.status === "playing") {
      readAloudController.pause();
    }
    setDumping(true);
    setDumpResult(null);
    try {
      const result = await readAloudController.dumpDebug({
        ...(note.trim() ? { note: note.trim() } : {}),
        domSnapshot: getReadAloudHighlightDebug(),
      });
      if (!result) {
        setDumpResult({ error: "No active environment audio stream to dump." });
        setDumping(false);
        return;
      }
      let copied = false;
      try {
        await navigator.clipboard.writeText(result.dir);
        copied = true;
      } catch {
        copied = false;
      }
      setDumpResult({ dir: result.dir, files: result.files, copied });
      setDumping(false);
    } catch (error) {
      setDumpResult({
        error: error instanceof Error ? error.message : "Failed to dump read-aloud debug bundle.",
      });
      setDumping(false);
    }
  };

  const handleCopyDir = async () => {
    if (!dumpResult?.dir) return;
    try {
      await navigator.clipboard.writeText(dumpResult.dir);
      setDumpResult({ ...dumpResult, copied: true });
    } catch {
      // Ignore clipboard failures.
    }
  };

  const onHeaderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
  };

  const onHeaderPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = panelRef.current?.getBoundingClientRect();
    const width = rect?.width ?? 400;
    const height = rect?.height ?? 320;
    const x = Math.max(8, Math.min(window.innerWidth - width - 8, event.clientX - drag.offsetX));
    const y = Math.max(8, Math.min(window.innerHeight - height - 8, event.clientY - drag.offsetY));
    setPosition({ x, y });
  };

  const onHeaderPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  return (
    <div
      ref={panelRef}
      data-testid="read-aloud-debug-hud"
      style={position ? { left: position.x, top: position.y } : { right: 16, bottom: 76 }}
      className="fixed z-90 w-[400px] max-w-[calc(100vw-24px)] select-text rounded-lg border border-border bg-popover/95 font-mono text-2xs leading-snug text-popover-foreground shadow-2xl backdrop-blur-md"
    >
      <div
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        className="flex cursor-grab items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 active:cursor-grabbing"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <GripHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <BugIcon className="size-3.5 shrink-0 text-warning" />
          <span className="truncate font-semibold text-foreground">Read Aloud Debug</span>
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
            {state.status}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className={`rounded border px-1.5 py-0.5 text-3xs font-medium ${timingBadge.tone}`}>
            {timingBadge.label}
          </span>
          <button
            type="button"
            aria-label="Close Read Aloud Debug HUD"
            onClick={() => setReadAloudDebugHudOpen(false)}
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="space-y-2 p-2.5">
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 rounded border border-border bg-card/80 px-2 py-1.5">
          <div>
            <span className="text-muted-foreground">clock: </span>
            <span className="font-semibold text-foreground">{formatSeconds(clockSeconds)}</span>
            {playback && playback.opensAt > 0 ? (
              <span className="text-warning"> (open+{playback.opensAt.toFixed(2)}s)</span>
            ) : null}
          </div>
          <div>
            <span className="text-muted-foreground">rate: </span>
            <span>{playback ? `${playback.clock.rate.toFixed(2)}x` : "-"}</span>
            <span className="text-muted-foreground"> · words: </span>
            <span>
              {currentIndex >= 0 ? currentIndex + 1 : 0}/{words.length}
              {playback?.timingsDone ? " ok" : "..."}
            </span>
          </div>
          <div className="truncate">
            <span className="text-muted-foreground">provider: </span>
            <span>
              {serverDebug
                ? `${serverDebug.provider}/${serverDebug.voice || serverDebug.model || "default"}`
                : (snapshot.reading?.settings.provider ?? "-")}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">aligner: </span>
            <span
              className={
                serverDebug?.alignerState === "installed"
                  ? "text-success"
                  : serverDebug?.alignerState === "not-installed"
                    ? "text-destructive"
                    : "text-foreground"
              }
            >
              {serverDebug?.alignerState ?? "-"}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">PCM/MP3: </span>
            <span>
              {serverDebug
                ? `${serverDebug.pcmDurationSeconds.toFixed(2)}s / ${serverDebug.mp3DurationSeconds.toFixed(2)}s`
                : "-"}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">MP3-PCM: </span>
            <span
              className={
                pcmVsMp3Delta !== null && Math.abs(pcmVsMp3Delta) > 0.15
                  ? "font-semibold text-warning"
                  : "text-foreground"
              }
            >
              {pcmVsMp3Delta !== null ? formatMs(pcmVsMp3Delta) : "-"}
            </span>
            {serverDebug && serverDebug.leadCutSeconds > 0 ? (
              <span className="text-muted-foreground">
                {" "}
                · cut={serverDebug.leadCutSeconds.toFixed(2)}s
              </span>
            ) : null}
          </div>
        </div>

        <div className="rounded border border-border bg-card/80 px-2 py-1.5">
          <div className="mb-1 flex items-center justify-between text-3xs text-muted-foreground">
            <span>ACTIVE WORD WINDOW</span>
            <span>
              {activeWord && clockSeconds !== undefined
                ? `dStart ${formatMs(clockSeconds - activeWord.startSeconds)}`
                : "-"}
            </span>
          </div>
          {wordWindow.length === 0 ? (
            <div className="text-muted-foreground">No timed words yet.</div>
          ) : (
            <div className="space-y-0.5">
              {wordWindow.map((word, offset) => {
                const idx = windowStart + offset;
                const isCurrent = idx === currentIndex;
                const text = chunkText.slice(word.start, word.end) || "(empty)";
                return (
                  <div
                    key={`${idx}-${word.start}`}
                    className={`flex items-center justify-between gap-2 rounded px-1.5 py-0.5 ${
                      isCurrent
                        ? "bg-success/15 text-foreground ring-1 ring-success/40"
                        : "text-muted-foreground"
                    }`}
                  >
                    <span className="truncate">
                      <span className="text-muted-foreground">#{idx} </span>
                      <span className={isCurrent ? "font-semibold" : ""}>{text}</span>
                    </span>
                    <span className="shrink-0 text-3xs tabular-nums">
                      {word.startSeconds.toFixed(3)}-{word.endSeconds.toFixed(3)}s
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="space-y-0.5 rounded border border-border bg-card/80 px-2 py-1.5">
          <div className="flex items-center justify-between text-3xs">
            <span className="text-muted-foreground">DOM HIGHLIGHT</span>
            <span
              className={
                !domDebug
                  ? "text-muted-foreground"
                  : domDebug.strategy === "miss" || !domDebug.wordMatched
                    ? "font-semibold text-destructive"
                    : domDebug.blockRangeFallback
                      ? "text-warning"
                      : "text-success"
              }
            >
              {domDebug
                ? `${domDebug.strategy}${!domDebug.wordMatched ? " · WORD MISS" : ""}${
                    domDebug.blockRangeFallback ? " · BLOCK FALLBACK" : ""
                  }`
                : "-"}
            </span>
          </div>
          {domDebug ? (
            <>
              <div className="truncate">
                <span className="text-muted-foreground">cue-&gt;dom: </span>
                <span className="text-foreground">
                  {domDebug.requestedCue
                    ? `"${domDebug.requestedCue.text}" #${domDebug.requestedCue.occurrence}`
                    : "null"}
                </span>
                <span className="text-muted-foreground"> -&gt; </span>
                <span className={domDebug.wordMatched ? "text-success" : "text-destructive"}>
                  {domDebug.matchedWordText ? `"${domDebug.matchedWordText}"` : "none"}
                </span>
              </div>
              {domDebug.matchedBlockPreview ? (
                <div className="truncate text-3xs text-muted-foreground">
                  block: {domDebug.matchedBlockPreview}
                </div>
              ) : null}
            </>
          ) : (
            <div className="text-muted-foreground">No active highlight.</div>
          )}
        </div>

        {serverDebug && serverDebug.pieces.length > 0 ? (
          <div className="rounded border border-border bg-card/80 px-2 py-1.5">
            <div className="mb-1 flex items-center justify-between text-3xs text-muted-foreground">
              <span>PIECES ({serverDebug.pieces.length})</span>
              <span>start · pcm · aligned/exp · alignMs</span>
            </div>
            <div className="max-h-24 space-y-0.5 overflow-y-auto">
              {serverDebug.pieces.map((piece) => {
                const isActivePiece = activePiece?.index === piece.index;
                const isFallback = piece.mode !== "aligned" && piece.mode !== "provider";
                return (
                  <div
                    key={piece.index}
                    className={`flex items-center justify-between gap-2 rounded px-1 py-0.5 text-3xs tabular-nums ${
                      isActivePiece ? "bg-accent text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span>P{piece.index}</span>
                      <span className={isFallback ? "font-semibold text-warning" : "text-success"}>
                        {piece.mode}
                      </span>
                    </span>
                    <span>
                      @{piece.startSeconds.toFixed(2)}s · {piece.pcmDurationSeconds.toFixed(2)}s ·{" "}
                      {piece.alignedWords}/{piece.expectedWords}w · {piece.alignMs}ms
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5 border-t border-border pt-2">
          <input
            type="text"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Optional note (e.g. heard 'foo', highlighted 'bar')"
            className="w-full rounded border border-input bg-background px-2 py-1 text-2xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={dumping || !playback}
              onClick={() => void handleDump(true)}
              className="flex flex-1 items-center justify-center gap-1.5 rounded border border-warning/50 bg-warning/15 px-2 py-1 text-2xs font-medium text-warning hover:bg-warning/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <PauseIcon className="size-3" />
              {dumping ? "Dumping..." : "Pause + Dump Bundle"}
            </button>
            <button
              type="button"
              disabled={dumping || !playback}
              onClick={() => void handleDump(false)}
              className="flex items-center justify-center gap-1 rounded border border-border bg-muted px-2 py-1 text-2xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              <CameraIcon className="size-3" />
              Dump Live
            </button>
          </div>
          {dumpResult ? (
            <div
              className={`rounded border px-2 py-1 text-3xs ${
                dumpResult.error
                  ? "border-destructive/50 bg-destructive/15 text-destructive"
                  : "border-success/50 bg-success/15 text-success"
              }`}
            >
              {dumpResult.error ? (
                dumpResult.error
              ) : (
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate">
                    Saved ({dumpResult.files?.join(", ")}): {dumpResult.dir}
                  </span>
                  <button
                    type="button"
                    aria-label="Copy bundle directory path"
                    onClick={() => void handleCopyDir()}
                    className="shrink-0 rounded p-0.5 text-success hover:bg-success/20"
                  >
                    {dumpResult.copied ? (
                      <CheckIcon className="size-3" />
                    ) : (
                      <CopyIcon className="size-3" />
                    )}
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

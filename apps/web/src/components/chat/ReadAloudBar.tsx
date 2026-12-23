import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import type { RefObject } from "react";
import {
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { observeResize } from "~/lib/observeResize";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isBrowserSurfaceFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { getTerminalFocusOwner } from "~/lib/terminalFocus";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { readAloudController } from "../../speech/readAloud";
import {
  readAloudAway,
  returnToReadAloud,
  subscribeReadAloudAway,
} from "../../speech/readAloudHighlight";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import {
  READ_ALOUD_ACTION_KEYS_ATTRIBUTE,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
  canStopReadAloudOnEscape,
  eventPathContainsSelector,
} from "./composerFocusRedirect";
import { VoiceWaveform } from "./VoiceInputPill";
import { isFileReadAloudId } from "../files/FileReadAloudAction";

const PLAY_PAUSE_KEY = "h";
const STEP_BACK_KEY = "u";
const STEP_FORWARD_KEY = "i";
const SLOWER_KEY = "j";
const FASTER_KEY = "k";
const READ_ALOUD_ACTION_KEYS = `${PLAY_PAUSE_KEY}${STEP_BACK_KEY}${STEP_FORWARD_KEY}${SLOWER_KEY}${FASTER_KEY}`;

/**
 * The places the player can show: each composer claims its own thread's replies, and the file
 * preview claims files. A reading shows in the first visible place that claims it, else in the
 * first visible composer, so it is never read without a way to stop it, and never shown twice.
 */
interface PlayerHost {
  readonly token: string;
  readonly claims: (id: string) => boolean;
  readonly composer: boolean;
  visible: boolean;
}
let hosts: readonly PlayerHost[] = [];
let hostsVersion = 0;
const hostListeners = new Set<() => void>();
function hostsChanged() {
  hostsVersion++;
  for (const listener of hostListeners) listener();
}
function subscribeHosts(listener: () => void) {
  hostListeners.add(listener);
  return () => {
    hostListeners.delete(listener);
  };
}
const readHostsVersion = () => hostsVersion;
function playerHost(id: string) {
  const shown = hosts.filter((host) => host.visible);
  return shown.find((host) => host.claims(id)) ?? shown.find((host) => host.composer) ?? null;
}

/**
 * What read aloud is doing, how loud, how fast: tucked above the composer while one of its
 * thread's replies is read, and at the foot of the file preview while a file is.
 */
export function ReadAloudBar(props: {
  readonly placement?: "composer" | "file";
  /** The thread whose replies this composer's player shows. */
  readonly threadKey?: string;
  /** The place the player shows in, watched to tell whether it is on screen. */
  readonly placeRef?: RefObject<HTMLElement | null>;
}) {
  const placement = props.placement ?? "composer";
  const { threadKey, placeRef } = props;
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  // A side chat counts: only the one player showing listens, so its shortcuts cannot clash.
  const hiddenThread = use(HiddenThreadContext);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const token = useId();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers where the player can show and follows whether that place is on screen.
  useEffect(() => {
    // A panel can stay mounted out of sight, so this watches the place's size, not its mount.
    const target = placeRef ? placeRef.current : (anchorRef.current?.parentElement ?? null);
    if (!target || hiddenThread) return;
    const host: PlayerHost = {
      token,
      claims:
        placement === "file"
          ? isFileReadAloudId
          : (id) => threadKey !== undefined && id.startsWith(`${threadKey}:`),
      composer: placement === "composer",
      visible: false,
    };
    const measure = () => {
      const box = target.getBoundingClientRect();
      const visible = box.width > 0 && box.height > 0;
      if (visible === host.visible) return;
      host.visible = visible;
      hostsChanged();
    };
    hosts = [...hosts, host];
    measure();
    const stopObserving = observeResize(target, measure);
    return () => {
      stopObserving();
      hosts = hosts.filter((entry) => entry !== host);
      hostsChanged();
    };
  }, [token, placement, threadKey, placeRef, hiddenThread]);
  useSyncExternalStore(subscribeHosts, readHostsVersion);
  const placed = state.id !== null && playerHost(state.id)?.token === token;
  const away = useSyncExternalStore(subscribeReadAloudAway, readAloudAway);
  const settings = useClientSettings((value) => value.readAloud);
  const view = useOwnerWindow();
  const shown =
    placed &&
    (state.status === "loading" || state.status === "playing" || state.status === "paused");
  const reading = state.status === "loading" || state.status === "playing";
  const previousReadingRef = useRef<{ readonly id: string | null; readonly reading: boolean }>({
    id: null,
    reading: false,
  });
  const [level, setLevel] = useState(0);
  const applySpeed = (speed: number) => {
    void updateClientSettings({ readAloud: { ...settings, speed } });
    void readAloudController.setSpeed(speed);
  };
  const stepSpeed = (delta: -1 | 1) => {
    let nearest = 0;
    for (let index = 1; index < READ_ALOUD_SPEEDS.length; index++) {
      if (
        Math.abs(READ_ALOUD_SPEEDS[index]! - settings.speed) <
        Math.abs(READ_ALOUD_SPEEDS[nearest]! - settings.speed)
      ) {
        nearest = index;
      }
    }
    const next = READ_ALOUD_SPEEDS[nearest + delta];
    if (next !== undefined) applySpeed(next);
  };
  const onShortcutKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
      (event.target instanceof Element && event.target.closest("[data-keybinding-capture]")) ||
      view.document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)
    ) {
      return;
    }
    const key = surfaceShortcutKey(event);
    if (key === null || key.length !== 1 || !READ_ALOUD_ACTION_KEYS.includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === PLAY_PAUSE_KEY) {
      if (state.status === "paused") void readAloudController.resume();
      else readAloudController.pause();
    } else if (key === STEP_BACK_KEY) {
      void readAloudController.step(-1);
    } else if (key === STEP_FORWARD_KEY) {
      void readAloudController.step(1);
    } else if (key === SLOWER_KEY) {
      stepSpeed(-1);
    } else if (key === FASTER_KEY) {
      stepSpeed(1);
    }
  });
  const onEscapeKey = useEffectEvent((event: KeyboardEvent) => {
    if (!canStopReadAloudOnEscape(event) || isCommandPaletteOpen()) return;
    if (view === window && (getTerminalFocusOwner() !== null || isBrowserSurfaceFocused())) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    readAloudController.stop();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follows the playing audio's loudness, which only the player reports.
  useEffect(() => (shown ? readAloudController.subscribeLevel(setLevel) : undefined), [shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a document listener that pauses reading when a page video or audio starts.
  useEffect(() => {
    if (!shown) return;
    // Media events do not bubble, so only a capture listener hears every page video start.
    // The read-aloud audio is never in the document, so it does not pause itself.
    const pauseForMedia = () => readAloudController.pause();
    view.document.addEventListener("play", pauseForMedia, true);
    return () => view.document.removeEventListener("play", pauseForMedia, true);
  }, [shown, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Releases composer focus when reading starts or resumes so single-key playback shortcuts work immediately.
  useEffect(() => {
    if (hiddenThread) return;
    const previous = previousReadingRef.current;
    previousReadingRef.current = { id: state.id, reading };
    if (!reading || (previous.reading && previous.id === state.id)) return;
    const active = view.document.activeElement;
    if (
      active instanceof HTMLElement &&
      active.closest('[data-chat-composer-form="true"]') !== null &&
      active.closest(TYPE_TO_FOCUS_EDITABLE_SELECTOR) !== null
    ) {
      active.blur();
    }
  }, [hiddenThread, reading, state.id, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listens for single-key playback shortcuts on capture and Escape stop on bubble while read aloud is active.
  useEffect(() => {
    if (!shown || hiddenThread) return;
    view.document.addEventListener("keydown", onShortcutKey, true);
    view.addEventListener("keydown", onEscapeKey);
    return () => {
      view.document.removeEventListener("keydown", onShortcutKey, true);
      view.removeEventListener("keydown", onEscapeKey);
    };
  }, [hiddenThread, shown, view]);
  // Without a place to watch, an empty element finds the one it renders in.
  const anchor = placeRef ? null : <div ref={anchorRef} hidden />;
  if (!shown) return anchor;
  const paused = state.status === "paused";
  const toggle = paused ? gt`Resume reading` : gt`Pause reading`;
  const bar = (
    <ComposerBanner.Root
      detached={placement === "file"}
      role="toolbar"
      aria-label={gt`Read aloud`}
      {...{
        [READ_ALOUD_ACTION_KEYS_ATTRIBUTE]: hiddenThread ? undefined : READ_ALOUD_ACTION_KEYS,
      }}
    >
      <ComposerBanner.Row>
        <ComposerBanner.Content className="gap-1.5">
          <BarButton
            label={toggle}
            shortcut={hiddenThread ? undefined : "H"}
            onClick={() =>
              paused ? void readAloudController.resume() : readAloudController.pause()
            }
          >
            {paused ? (
              <PlayIcon className="fill-current" />
            ) : (
              <PauseIcon className="fill-current" />
            )}
          </BarButton>
          {/* Trimmed to its capitals, so centering lines the letters up with the icon, not the line box. */}
          <span className="min-w-0 truncate py-1 font-medium [text-box:trim-both_cap_alphabetic]">
            {state.status === "loading"
              ? gt`Preparing to read`
              : paused
                ? gt`Paused`
                : gt`Reading aloud`}
          </span>
          {settings.provider === "google" && state.cached !== undefined ? (
            <span
              className={
                state.cached
                  ? "shrink-0 rounded-full bg-success/15 px-1.5 py-0.5 text-3xs font-semibold leading-none text-success"
                  : "shrink-0 rounded-full bg-info/15 px-1.5 py-0.5 text-3xs font-semibold leading-none text-info"
              }
            >
              {state.cached ? `⚡ ${gt`Cached`}` : gt`Live`}
            </span>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="flex-nowrap">
          {away ? (
            <Badge
              variant="info"
              size="control"
              render={<button type="button" onClick={returnToReadAloud} />}
            >
              {away === "above" ? <ArrowUpIcon /> : <ArrowDownIcon />}
              {gt`Jump to current`}
            </Badge>
          ) : null}
          <div className="flex w-12 items-center">
            <VoiceWaveform level={paused ? 0 : level} />
          </div>
          {/* As wide as the widest speed, so picking one never moves the waveform. */}
          <div className="flex w-18 justify-end">
            <Select
              value={String(settings.speed)}
              onValueChange={(value) => applySpeed(Number(value))}
            >
              <SelectTrigger size="compact" variant="ghost" aria-label={gt`Read-aloud speed`}>
                <SelectValue>{speedFormat.format(settings.speed)}×</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {READ_ALOUD_SPEEDS.map((speed) => (
                  <SelectItem key={speed} value={String(speed)}>
                    {speedFormat.format(speed)}×
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <BarButton
            label={gt`Stop reading`}
            shortcut={hiddenThread ? undefined : "Esc"}
            ariaKeyShortcuts={hiddenThread ? undefined : "Escape"}
            onClick={() => readAloudController.stop()}
          >
            <SquareIcon className="fill-current" />
          </BarButton>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
  return (
    <>
      {anchor}
      {placement === "file" ? (
        <div className="shrink-0 px-3 pb-3 transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
          {bar}
        </div>
      ) : (
        <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
          {bar}
        </ComposerBanner.Attachment>
      )}
    </>
  );
}

function BarButton(props: {
  readonly label: string;
  readonly shortcut?: string | undefined;
  readonly ariaKeyShortcuts?: string | undefined;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={props.label}
            aria-keyshortcuts={props.ariaKeyShortcuts ?? props.shortcut}
            onClick={props.onClick}
          >
            {props.children}
          </Button>
        }
      />
      <TooltipPopup>
        <span className="inline-flex items-center gap-1.5">
          <span>{props.label}</span>
          {props.shortcut ? <Kbd aria-hidden="true">{props.shortcut}</Kbd> : null}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

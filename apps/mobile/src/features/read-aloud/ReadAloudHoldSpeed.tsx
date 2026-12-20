import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { View, type ViewProps } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { alertReadAloudError } from "./ReadAloudButton";
import { readAloudController } from "./playback";
import { useReadAloudSettings } from "./useReadAloudSettings";

const HOLD_EDGE_WIDTH = 80;
// Before the system's 500ms long press, which would select text or open a link's menu.
const HOLD_DELAY_MS = 300;

/**
 * The view around the thread feed: while a reply in this thread is read aloud, holding the feed's right edge
 * plays it at 2×, or 3× when it already plays at 2× or faster, until the finger lifts.
 */
export function ReadAloudHoldSpeedView({
  environmentId,
  threadId,
  labelTop,
  ...viewProps
}: ViewProps & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly labelTop: number;
}) {
  const gt = useGT();
  const { speed } = useReadAloudSettings();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  // Loading counts: each chunk of a long reply loads, and that must not end a hold.
  const readingId = useSyncExternalStore(readAloudController.subscribe, () => {
    const { id, status } = readAloudController.getSnapshot();
    return (status === "playing" || status === "loading") &&
      id?.startsWith(`${environmentId}:${threadId}:`)
      ? id
      : null;
  });
  const [held, setHeld] = useState(false);
  const heldSpeed = speed >= 2 ? 3 : 2;
  const enabled = readingId !== null && heldSpeed > speed;
  const boostedId = held && enabled ? readingId : null;

  const setSpeed = useEffectEvent((id: string, next: number) => {
    void readAloudController
      .setSpeed(next)
      ?.then(() => alertReadAloudError(id, gt`Could not read aloud`));
  });
  // Reads the speed saved by then, which the player's menu can change during a hold.
  const restoreSpeed = useEffectEvent((id: string) => setSpeed(id, speed));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the cleanup puts the player's speed back however the hold ends: release, pause, or leaving the thread
  useEffect(() => {
    if (boostedId === null) return;
    // A speed set while a chunk loads starts its speech over, so a hold begun then waits for it.
    let boosted = false;
    const boost = () => {
      if (boosted || readAloudController.getSnapshot().status !== "playing") return;
      boosted = true;
      setSpeed(boostedId, heldSpeed);
    };
    const unsubscribe = readAloudController.subscribe(boost);
    boost();
    return () => {
      unsubscribe();
      if (boosted && readAloudController.getSnapshot().id === boostedId) restoreSpeed(boostedId);
    };
  }, [boostedId, heldSpeed]);

  // A pan, unlike a long press, lets the finger drift once the hold has started.
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
  const hold = Gesture.Pan()
    .enabled(enabled)
    .hitSlop({ right: 0, width: HOLD_EDGE_WIDTH })
    .activateAfterLongPress(HOLD_DELAY_MS)
    // Android's default distance can start the hold from a scroll before the delay is up.
    .minDistance(10_000)
    .shouldCancelWhenOutside(false)
    .runOnJS(true)
    .onStart(() => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setHeld(true);
    })
    .onFinalize(() => setHeld(false));

  return (
    <GestureDetector gesture={hold}>
      <View collapsable={false} style={{ flex: 1 }}>
        <View {...viewProps} />
        {boostedId === null ? null : (
          <Animated.View
            pointerEvents="none"
            className="absolute inset-x-0 items-center"
            style={{ top: labelTop }}
            entering={FadeIn.duration(120)}
            exiting={FadeOut.duration(120)}
          >
            <GlassSurface style={{ borderRadius: 999 }}>
              <View className="flex-row items-center gap-1.5 px-3.5 py-2">
                <Text className="font-t3-medium text-sm tabular-nums text-foreground">
                  {gt`${{ speed: speedFormat.format(heldSpeed) }}×`}
                </Text>
                <View className="flex-row">
                  <SymbolView
                    name="play.fill"
                    size={9}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                  <SymbolView
                    name="play.fill"
                    size={9}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                </View>
              </View>
            </GlassSurface>
          </Animated.View>
        )}
      </View>
    </GestureDetector>
  );
}

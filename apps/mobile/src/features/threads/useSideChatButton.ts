import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import {
  clearComposerDraft,
  getComposerDraftSnapshot,
  updateComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/** Moving a side chat between the inspector and full screen unmounts it for a moment. */
const LEFT_AFTER_MS = 1_000;

/** Side chats the button made that may still be unused. */
const maybeUnused = new Set<string>();
const shownCounts = new Map<string, number>();

function hasUnsentContent(key: string) {
  const draft = getComposerDraftSnapshot(key);
  return (
    draft.text.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.context?.records.length ?? 0) > 0 ||
    (appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[key]?.length ?? 0) > 0
  );
}

/**
 * The thread bar's side chat button: forks the thread into an empty side chat and opens it. As on
 * web, leaving a side chat unused deletes it, unless something is still unsent in it.
 */
export function useSideChatButton(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: string | null;
  readonly thread: EnvironmentThreadShell | null;
  readonly unavailableReason: string | null;
  readonly canOperate: boolean;
}): AppBarAction | null {
  const { environmentId, threadId, thread, unavailableReason } = input;
  const gt = useGT();
  const m = useMessages();
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const openLinkedThread = useOpenLinkedThread();
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);

  const discardIfUnused = async (ref: ScopedThreadRef) => {
    const key = scopedThreadKey(ref);
    if (!maybeUnused.has(key) || hasUnsentContent(key)) return;
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    if (shell !== null && sideChatHasStarted(shell)) {
      maybeUnused.delete(key);
      return;
    }
    // The server also keeps a side chat whose first message has not reached this device.
    const result = await deleteThread({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, onlyIfUnused: true },
    });
    if (result._tag !== "Success") return;
    maybeUnused.delete(key);
    if (!hasUnsentContent(key)) clearComposerDraft(key);
  };
  const discardRef = useRef(discardIfUnused);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the unmount cleanup below needs the latest command
  useEffect(() => {
    discardRef.current = discardIfUnused;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving a screen has no single event across Back, swipe and the inspector
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
    const key = scopedThreadKey(ref);
    shownCounts.set(key, (shownCounts.get(key) ?? 0) + 1);
    return () => {
      const count = (shownCounts.get(key) ?? 1) - 1;
      if (count > 0) shownCounts.set(key, count);
      else shownCounts.delete(key);
      if (!maybeUnused.has(key)) return;
      setTimeout(() => {
        if (!shownCounts.has(key)) void discardRef.current(ref);
      }, LEFT_AFTER_MS);
    };
  }, [environmentId, threadId]);

  if (
    thread === null ||
    thread.lineage.sideChat === true ||
    thread.lineage.relationshipToParent === "subagent"
  ) {
    return null;
  }

  const open = async () => {
    const source = scopeThreadRef(thread.environmentId, thread.id);
    const target = scopeThreadRef(thread.environmentId, ThreadId.make(uuidv4()));
    const targetKey = scopedThreadKey(target);
    const stillOnSourcePage = watchShownPage();
    const fork = await forkSideChat({
      environmentId: source.environmentId,
      input: {
        sourceThreadId: source.threadId,
        targetThreadId: target.threadId,
        title: m(msg("Side chat")),
        creationSource: "mobile",
      },
    });
    if (fork._tag === "Failure") {
      if (isAtomCommandInterrupted(fork)) return;
      Dialog.alert(
        gt`Side chat not started`,
        errorDisplayMessage(squashAtomCommandFailure(fork), m) ?? gt`Could not start a side chat.`,
      );
      return;
    }
    maybeUnused.add(targetKey);
    if (!(await waitForThreadShell(target))) {
      Dialog.alert(
        gt`Side chat not started`,
        gt`The side chat was created, but it did not reach this device.`,
      );
      void discardIfUnused(target);
      return;
    }
    if (!stillOnSourcePage()) {
      void discardIfUnused(target);
      return;
    }
    // The parent's composer may hold picks its thread only gets on its next send.
    const { modelSelection, runtimeMode } = getComposerDraftSnapshot(scopedThreadKey(source));
    updateComposerDraftSettings(targetKey, {
      ...(modelSelection === undefined ? {} : { modelSelection }),
      ...(runtimeMode === undefined ? {} : { runtimeMode }),
    });
    openLinkedThread(target);
  };

  return {
    accessibilityLabel: gt`New side chat`,
    icon: "plus.bubble",
    separateBackground: false,
    disabled: !input.canOperate,
    loading: pending,
    onPress: () => {
      if (pendingRef.current) return;
      if (unavailableReason !== null) {
        Dialog.alert(gt`Side chat not started`, unavailableReason);
        return;
      }
      pendingRef.current = true;
      setPending(true);
      void open().finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
    },
  };
}

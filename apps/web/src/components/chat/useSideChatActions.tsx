import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useAtomValue } from "@effect/atom-react";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useRef } from "react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, useSideChats } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadShells, threadFamilies } from "../../state/threads";
import { requestSideChatStart, subscribeSideChatStart } from "./sideChatActionBus";
import { SideChatMenuItems } from "./SideChatMenu";
import type { ChatShortcutCommands } from "./useChatShortcuts";

const PENDING_THREAD_FAMILY = Atom.make(AsyncResult.initial<OrchestrationV2ThreadFamily, never>());

export function useSideChatActions(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly embedded: boolean;
  readonly isServerThread: boolean;
  readonly activeEnvironmentBootstrapComplete: boolean;
  readonly onStartSideChat: (runId: RunId | null) => Promise<void>;
}) {
  const {
    environmentId,
    activeThreadRef,
    embedded,
    isServerThread,
    activeEnvironmentBootstrapComplete,
    onStartSideChat,
  } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds omitted side-chat rows for the parent while individual panel tabs mount and unmount
  useEffect(() => {
    if (!activeThreadRef || embedded || !isServerThread || !activeEnvironmentBootstrapComplete) {
      return;
    }
    return threadFamilies.mount(
      appAtomRegistry,
      activeThreadRef.environmentId,
      activeThreadRef.threadId,
    );
  }, [activeEnvironmentBootstrapComplete, activeThreadRef, embedded, isServerThread]);
  const sideChats = useSideChats(isServerThread && !embedded ? activeThreadRef : null);
  const familyRead = threadFamilyRead(
    useAtomValue(
      !activeThreadRef || embedded || !isServerThread
        ? PENDING_THREAD_FAMILY
        : threadFamilies.familyAtom(activeThreadRef.environmentId, activeThreadRef.threadId),
    ),
  );
  const knownSideChats = useRef<{ key: string; ids: ReadonlySet<ThreadId> } | null>(null);
  const sideChatTitlesById = new Map(sideChats.map((sideChat) => [sideChat.id, sideChat.title]));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles mounted side-chat tabs with the server thread shells
  useEffect(() => {
    // Only a settled family read can prove a saved side-chat tab is closed.
    if (
      !activeThreadRef ||
      embedded ||
      !isServerThread ||
      !activeEnvironmentBootstrapComplete ||
      familyRead !== "settled"
    ) {
      return;
    }
    const store = useRightPanelStore.getState();
    const key = scopedThreadKey(activeThreadRef);
    // Mounting family rows can invalidate the list captured by this render.
    // Wait for that render before treating an omitted row as a closed side chat.
    if (sideChats !== appAtomRegistry.get(environmentThreadShells.sideChatsAtom(activeThreadRef))) {
      return;
    }
    const openIds = sideChats.map((sideChat) => sideChat.id);
    const knownIds = new Set([
      ...(knownSideChats.current?.key === key ? knownSideChats.current.ids : []),
      ...openIds,
    ]);
    // Shell lineage also identifies saved tabs whose side chat was archived while the app was closed.
    for (const surface of selectThreadRightPanelState(store.byThreadKey, activeThreadRef)
      .surfaces) {
      if (
        surface.kind === "thread" &&
        readThreadShell(scopeThreadRef(activeThreadRef.environmentId, surface.threadId))?.lineage
          .sideChat === true
      ) {
        knownIds.add(surface.threadId);
      }
    }
    knownSideChats.current = { key, ids: knownIds };
    store.reconcileSideChatSurfaces(activeThreadRef, openIds, knownIds);
  }, [
    activeEnvironmentBootstrapComplete,
    activeThreadRef,
    embedded,
    familyRead,
    isServerThread,
    sideChats,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the mounted parent chat to the global side-chat command
  useEffect(() => {
    if (embedded) return;
    return subscribeSideChatStart(() => void onStartSideChat(null));
  }, [embedded, onStartSideChat]);
  const sideChatMenuItems =
    !embedded && isServerThread && activeThreadRef ? (
      <SideChatMenuItems parentRef={activeThreadRef} />
    ) : null;

  const sideChatShortcuts = {
    "thread.sideChat": ({ event }) => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (!event.repeat) requestSideChatStart();
    },
  } satisfies ChatShortcutCommands;
  return { sideChatTitlesById, sideChatMenuItems, sideChatShortcuts };
}

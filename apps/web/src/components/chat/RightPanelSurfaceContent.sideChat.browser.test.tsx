import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createRef, useState } from "react";
import { act, render } from "../../../test/render";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { ChatPaneScope, useChatPaneFocusStore } from "../../chatPaneScope";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";

// Keep the real panel dispatch, pane ownership and Tiptap lifecycle; the full
// conversation's RPC/query dependencies do not affect editor mounting.
vi.mock("../ChatView", () => ({ default: PaneComposer }));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useQuietThreadShell: () => {
    const lineage = {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: null,
      sideChat: true,
    } satisfies OrchestrationV2ThreadShell["lineage"];
    return {
      lineage,
      source: { lineage },
      title: "Side chat",
      deletedAt: null,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
    };
  },
  useQuietThreadProjection: () => null,
}));

const environmentId = EnvironmentId.make("side-chat-test");
const parentRef = scopeThreadRef(environmentId, ThreadId.make("parent"));
const noop = () => {};

function PaneComposer({ threadId }: { threadId: ThreadId }) {
  const [value, setValue] = useState("");
  return (
    <ChatPaneScope paneKey={threadId} embedded={threadId !== parentRef.threadId}>
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value={value}
        cursor={value.length}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        ariaLabel={threadId}
        onChange={setValue}
        onPaste={noop}
      />
    </ChatPaneScope>
  );
}

function Workspace({ child }: { child: string | null }) {
  const surface = child
    ? { kind: "thread" as const, id: `thread:${child}` as const, threadId: ThreadId.make(child) }
    : null;
  return (
    <>
      <PaneComposer threadId={parentRef.threadId} />
      <RightPanelSurfaceContent
        issuesSupported={false}
        sideChatParentPanel={{
          hostRef: parentRef,
          openToolDiff: () => {},
          runShellCommand: () => {},
        }}
        surface={surface}
        surfaces={surface ? [surface] : []}
        activeSurfaceId={child ? `thread:${child}` : null}
        threadRef={parentRef}
        serverThreadRef={parentRef}
        environmentId={environmentId}
        visible
        composerDraftTarget={parentRef}
        keybindings={[]}
        previewScripts={[]}
        workspaceMutationId={null}
        workspaceRevision={null}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
        onSendAnnotation={noop}
        onCloseSurface={noop}
        terminal={{
          launchContext: null,
          keybindings: [],
          onAddTerminalContext: noop,
          onSplitTerminal: noop,
          onSplitTerminalVertical: noop,
          onNewTerminal: noop,
          onActiveTerminalChange: noop,
          onCloseTerminal: noop,
        }}
        pullRequest={{
          capabilityKnown: true,
          supported: false,
          projectId: null,
          pullRequests: [],
          linkedPullRequest: null,
          branchPullRequest: null,
          onBack: undefined,
        }}
        files={{
          projectName: null,
          workspaceRoot: undefined,
          availableEditors: [],
          pendingSurfaceIds: new Set(),
          onOpenFile: noop,
          onPendingChange: noop,
        }}
      />
    </>
  );
}

it.each([null, "first"])(
  "mounts usable independent editors when opening or restoring a side chat (initial %s)",
  async (initial) => {
    useChatPaneFocusStore.setState({ panes: [], activeKey: null });
    useRightPanelStore.setState({ byThreadKey: {} });
    await using screen = await render(<Workspace child={initial} />, { router: false });
    const { container } = screen;
    await act(() => {
      flushSync(() => void screen.rerender(<Workspace child="first" />));
      // A lazy retry starts a concurrent render: Tiptap can dispose an editor
      // before that render commits. Both inputs must be ready in this commit.
      expect(container.querySelectorAll(".tiptap")).toHaveLength(2);
    });
    await userEvent.fill(
      container.querySelector<HTMLElement>('[aria-label="parent"]')!,
      "main draft",
    );
    await userEvent.fill(
      container.querySelector<HTMLElement>('[aria-label="first"]')!,
      "side draft",
    );
    expect(container.querySelector('[aria-label="parent"]')?.textContent).toBe("main draft");
    expect(container.querySelector('[aria-label="first"]')?.textContent).toBe("side draft");
    const sideRef = scopeThreadRef(environmentId, ThreadId.make("first"));
    await act(() => useRightPanelStore.getState().openFile(sideRef, "src/side-chat.ts"));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, parentRef)?.id,
    ).toBe("file:src/side-chat.ts");
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, sideRef),
    ).toBeNull();
    await act(() => flushSync(() => void screen.rerender(<Workspace child="second" />)));
    await act(() => useRightPanelStore.getState().openFile(sideRef, "src/unhosted.ts"));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, sideRef)?.id,
    ).toBe("file:src/unhosted.ts");
    expect(container.querySelector('[aria-label="second"]')?.textContent).toBe("");
    await act(() => flushSync(() => void screen.rerender(<Workspace child={null} />)));
    expect(container.querySelectorAll(".tiptap")).toHaveLength(1);
    expect(container.querySelector('[aria-label="parent"]')?.textContent).toBe("main draft");
  },
);

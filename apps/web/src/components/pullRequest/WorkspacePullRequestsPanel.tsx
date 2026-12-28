import { T, Var, useGT } from "gt-react";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { WorkspaceRepository } from "@t3tools/contracts/project";
import { useState, type ReactNode, type ComponentProps } from "react";
import { Tabs } from "@base-ui/react/tabs";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel";
import { PullRequestGlyph } from "./pullRequestIcons";
import GitActionsControl from "../GitActionsControl";
import { Button } from "../ui/button";
import type { DraftId } from "../../composerDraftStore";

export function WorkspacePullRequestsPanel({
  shortcutsEnabled,
  getShortcutContext,
  threadRef,
  projectId,
  repositories,
  statuses,
  initialRepositoryPath,
  composerDraftTarget,
  error,
  isPending,
  onRefresh,
}: {
  shortcutsEnabled: boolean;
  getShortcutContext: ComponentProps<typeof PullRequestDetailPanel>["getShortcutContext"];
  threadRef: ScopedThreadRef;
  projectId: ProjectId;
  repositories: readonly WorkspaceRepository[];
  statuses: readonly {
    repository: WorkspaceRepository;
    status: VcsStatusResult | null;
    error: string | null;
    isPending: boolean;
  }[];
  initialRepositoryPath: string | null;
  composerDraftTarget: ScopedThreadRef | DraftId;
  error: string | null;
  isPending: boolean;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const statusesByPath = new Map(statuses.map((entry) => [entry.repository.path, entry]));
  const initial = initialRepositoryPath ? statusesByPath.get(initialRepositoryPath) : undefined;
  const activePath =
    selectedPath ??
    (initial?.status?.pr ? initial.repository.path : null) ??
    statuses.find((entry) => entry.status?.pr)?.repository.path ??
    initialRepositoryPath ??
    repositories[0]?.path ??
    ".";
  const repository = repositories.find((entry) => entry.path === activePath);
  const state = statusesByPath.get(activePath);
  const pr = state?.status?.pr;
  const identity = repository?.repositoryIdentity;
  const remoteRepository =
    identity?.provider === "azure-devops" ? identity.name : identity?.displayName;
  let content: ReactNode;
  if (!repository) {
    content = (
      <p className="p-4 text-xs text-muted-foreground">
        {isPending
          ? gt`Loading workspace repositories…`
          : gt`This repository is no longer in the workspace.`}
      </p>
    );
  } else if (!repository.available) {
    content = (
      <p className="p-4 text-xs text-muted-foreground">
        <T>This repository is unavailable. Initialize it in the workspace, then refresh.</T>
      </p>
    );
  } else if (state?.error) {
    content = (
      <p role="alert" className="p-4 text-xs text-error">
        {state.error}
      </p>
    );
  } else if (pr && remoteRepository) {
    content = (
      <PullRequestDetailPanel
        key={`${threadRef.environmentId}:${threadRef.threadId}:${repository.path}:${pr.number}`}
        shortcutsEnabled={shortcutsEnabled}
        getShortcutContext={getShortcutContext}
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        reference={{
          projectId,
          repository: remoteRepository,
          number: pr.number,
          workspace: { threadId: threadRef.threadId, repositoryPath: repository.path },
        }}
        context="thread"
        composerDraftTarget={composerDraftTarget}
        onActed={onRefresh}
        browserUrl={pr.url}
      />
    );
  } else {
    let message = gt`Checking this branch for a pull request…`;
    if (state?.status) {
      message = pr
        ? gt`The repository remote could not be resolved.`
        : gt`No pull request for ${{ branch: state.status.refName ?? gt`this checkout` }}.`;
    }
    content = (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center text-xs text-muted-foreground">
        <div className="rounded-full bg-muted p-3">
          <PullRequestGlyph.pullRequest className="size-5" />
        </div>
        <p className="font-medium text-foreground">{message}</p>
        {state?.status && !pr && (
          <>
            <p className="max-w-xs">
              <T>
                Use Git actions to open a pull request for <Var>{repository.name}</Var>, or choose
                another repository above.
              </T>
            </p>
            <GitActionsControl
              key={repository.cwd}
              gitCwd={repository.cwd}
              name={repository.name}
              activeThreadRef={threadRef}
              syncThreadBranch={repository.path === "."}
            />
          </>
        )}
      </div>
    );
  }
  return (
    <Tabs.Root
      value={activePath}
      onValueChange={(value) => setSelectedPath(String(value))}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2">
        <Tabs.List
          aria-label={gt`Workspace pull requests`}
          className="flex min-w-0 flex-1 overflow-x-auto"
        >
          {repositories.map((entry) => {
            const entryPr = statusesByPath.get(entry.path)?.status?.pr;
            return (
              <Tabs.Tab
                key={entry.path}
                value={entry.path}
                className="shrink-0 border-b-2 border-transparent px-3 py-2 text-xs text-muted-foreground outline-none data-[active]:border-primary data-[active]:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {entry.name}
                {entryPr ? ` #${entryPr.number}` : ""}
              </Tabs.Tab>
            );
          })}
        </Tabs.List>
        <Button size="xs" variant="ghost" onClick={onRefresh}>
          <T>Refresh</T>
        </Button>
      </div>
      {error && (
        <p role="alert" className="px-3 py-2 text-xs text-error">
          {error}
        </p>
      )}
      <Tabs.Panel value={activePath} className="flex min-h-0 flex-1 flex-col">
        {content}
      </Tabs.Panel>
    </Tabs.Root>
  );
}

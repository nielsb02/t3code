import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";
import type { WorkspaceDiffRepository } from "../lib/workspaceDiff";
import { formatEnvironmentQueryError } from "../state/query";
import { reviewEnvironment } from "../state/review";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";

export function useWorkspaceDiff(
  environmentId: EnvironmentId | null,
  repositories: readonly WorkspaceDiffRepository[],
  baseRefs: Readonly<Record<string, string | null>>,
  ignoreWhitespace: boolean,
  mutationId?: string | null,
) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const queries = (() =>
    environmentId
      ? repositories
          .filter((repo) => repo.available)
          .map((repository) => {
            const baseRef = baseRefs[repository.cwd];
            const target = {
              environmentId,
              input: {
                cwd: repository.cwd,
                ...(baseRef ? { baseRef } : {}),
                ignoreWhitespace,
              },
            };
            return {
              repository,
              target,
              atom: revisionedQuery(reviewEnvironment.diffPreview(target), mutationId),
            };
          })
      : [])();
  const collection = (() =>
    Atom.make((get) =>
      queries.map(({ repository, atom }) => {
        const result = get(atom);
        return {
          repository,
          data: Option.getOrNull(AsyncResult.value(result)),
          dataUpdatedAt:
            result._tag === "Success"
              ? result.timestamp
              : result._tag === "Failure"
                ? (Option.getOrNull(result.previousSuccess)?.timestamp ?? 0)
                : 0,
          error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null,
          isPending: result._tag === "Initial" || result.waiting,
        };
      }),
    ))();
  const results = useAtomValue(collection);
  const refresh = (userInitiated = false) => {
    for (const { atom, target } of queries) {
      if (userInitiated) reviewEnvironment.markDiffPreviewUserRefresh(registry, target);
      registry.refresh(atom);
    }
  };
  return { results, refresh };
}

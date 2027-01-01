import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import * as Cause from "effect/Cause";
import { useCallback, useMemo } from "react";
import { appAtomRegistry } from "../../state/atom-registry";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";

export function useWorkspaceReviewSources(
  environmentId: EnvironmentId | undefined,
  repositories: readonly { path: string; cwd: string; available: boolean }[],
  enabled: boolean,
  ignoreWhitespace = false,
) {
  const queries = useMemo(
    () =>
      environmentId && enabled
        ? repositories
            .filter((repository) => repository.available)
            .map((repository) => {
              const target = { environmentId, input: { cwd: repository.cwd, ignoreWhitespace } };
              return {
                repository,
                target,
                lastSections: lastReviewGitSectionsAtom(
                  environmentId,
                  repository.cwd,
                  ignoreWhitespace,
                ),
                atom: reviewEnvironment.diffPreview(target),
              };
            })
        : [],
    [environmentId, repositories, enabled, ignoreWhitespace],
  );
  const aggregate = useMemo(
    () =>
      Atom.make((get) =>
        queries.map(({ repository, atom, lastSections }) => ({
          repository,
          result: get(atom),
          lastSections: get(lastSections),
        })),
      ),
    [queries],
  );
  const results = useAtomValue(aggregate);
  const entries = useMemo(
    () =>
      results.flatMap(({ repository, result, lastSections }) => {
        const data = Option.getOrNull(AsyncResult.value(result));
        return (data?.sources ?? lastSections).map((source) => ({ repository, source }));
      }),
    [results],
  );
  const failure = results.find(({ result }) => AsyncResult.isFailure(result));
  const error =
    failure && AsyncResult.isFailure(failure.result)
      ? `${failure.repository.path}: ${String(Cause.squash(failure.result.cause))}`
      : null;
  const refresh = useCallback(() => {
    for (const { atom, target } of queries) {
      reviewEnvironment.markDiffPreviewUserRefresh(appAtomRegistry, target);
      appAtomRegistry.refresh(atom);
    }
  }, [queries]);
  return {
    entries,
    error,
    // Every repository has answered once, so an empty list means no changes rather than loading.
    hasData: results.length > 0 && results.every(({ result }) => result._tag !== "Initial"),
    isPending: results.some(({ result }) => result._tag === "Initial" || result.waiting),
    refresh,
  };
}

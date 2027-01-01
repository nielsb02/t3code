import { vi } from "vite-plus/test";
import { FileFinder } from "@ff-labs/fff-node";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, afterEach, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorkspaceRepositories from "./WorkspaceRepositories.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const layerTest = WorkspaceEntries.layer.pipe(
  Layer.provideMerge(
    WorkspaceRepositories.layer.pipe(
      Layer.provide(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () => Effect.succeed(null),
        }),
      ),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* (opts?: { prefix?: string; git?: boolean }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: opts?.prefix ?? "t3code-workspace-entries-",
  });
  if (opts?.git) {
    yield* git(dir, ["init"]);
  }
  return dir;
});

function writeTextFile(
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });
}

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "WorkspaceEntries.test.git",
      command: "git",
      cwd,
      args,
      ...(env === undefined
        ? {}
        : {
            env: Object.fromEntries(
              Object.entries(env).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
          }),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const searchWorkspaceEntries = (input: {
  cwd: string;
  query: string;
  limit: number;
  kind?: "file" | "directory";
}) =>
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return yield* workspaceEntries.search(input);
  });

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("repositories", () => {
    it.effect("shares concurrent discovery without retaining completed membership", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(
          cwd,
          "t3.json",
          '{\n// Repository settings\n"repositories":{"paths":["projects/app"]},\n}',
        );
        yield* writeTextFile(cwd, "projects/app/file.txt");
        yield* git(path.join(cwd, "projects/app"), ["init"]);
        const vcs = yield* VcsProcess.VcsProcess;
        const calls = vi.spyOn(vcs, "run");
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* Effect.all(
          [
            entries.listRepositories({ cwd }),
            entries.listRepositories({ cwd }),
            entries.listRepositories({ cwd }),
          ],
          { concurrency: "unbounded" },
        );
        expect(
          calls.mock.calls.filter(([input]) => input.operation === "WorkspaceRepositories.list"),
        ).toHaveLength(2);
        yield* writeTextFile(cwd, "t3.json", "{}");
        expect(
          (yield* entries.listRepositories({ cwd })).repositories.map((repo) => repo.path),
        ).toEqual(["."]);
      }),
    );
    it.effect("uses a stable locale for repository discovery diagnostics", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const vcs = yield* VcsProcess.VcsProcess;
        const calls = vi.spyOn(vcs, "run");
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* entries.listRepositories({ cwd });
        expect(result.repositories).toMatchObject([{ path: ".", available: false }]);
        const discoveryCalls = calls.mock.calls.filter(
          ([input]) => input.operation === "WorkspaceRepositories.list",
        );
        expect(discoveryCalls.length).toBeGreaterThan(0);
        for (const [input] of discoveryCalls) expect(input.env).toMatchObject({ LC_ALL: "C" });
      }),
    );
    it.effect("explains that configured paths resolving to the root are already included", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const relative of [".", "./"]) {
          yield* writeTextFile(cwd, "t3.json", `{"repositories":{"paths":["${relative}"]}}`);
          const error = yield* entries.listRepositories({ cwd }).pipe(Effect.flip);
          expect(error).toMatchObject({
            _tag: "WorkspaceRepositoryDiscoveryError",
            message: `Repository path '${relative}' resolves to the workspace root, which is already included.`,
          });
        }
      }),
    );
    it.effect("discovers initialized nested submodules through their declarations", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const source = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(source, "module.txt", "nested module contents");
        yield* git(source, ["add", "."]);
        yield* git(source, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "initial",
        ]);
        yield* git(cwd, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          source,
          "packages/module",
        ]);
        yield* git(path.join(cwd, "packages/module"), [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          source,
          "vendor/nested",
        ]);
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"includeSubmodules":true}}');
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(
          (yield* entries.listRepositories({ cwd })).repositories.map((repo) => [
            repo.path,
            repo.kind,
            repo.available,
          ]),
        ).toEqual([
          [".", "root", true],
          ["packages/module", "submodule", true],
          ["packages/module/vendor/nested", "submodule", true],
        ]);
        expect((yield* entries.list({ cwd })).entries).toContainEqual({
          path: "packages/module/vendor/nested/module.txt",
          kind: "file",
        });
      }),
    );
    it.effect("preserves Git access for projects opened inside a repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "packages/app/t3.json", '{"repositories":{"paths":["src"]}}');
        yield* writeTextFile(cwd, "packages/app/src/index.ts");
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* entries.listRepositories({ cwd: path.join(cwd, "packages/app") });
        expect(result.repositories.map((repo) => [repo.path, repo.available])).toEqual([
          [".", true],
          ["src", false],
        ]);
      }),
    );
    it.effect("ranks matches across repositories and includes configured directory roots", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/app"]}}');
        yield* writeTextFile(cwd, ".gitignore", "projects/\n");
        yield* writeTextFile(cwd, "docs/target-old.txt");
        yield* writeTextFile(cwd, "projects/app/target.txt");
        yield* git(path.join(cwd, "projects/app"), ["init"]);
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const ranked = yield* entries.search({ cwd, query: "target.txt", limit: 1, kind: "file" });
        expect(ranked.entries).toEqual([{ path: "projects/app/target.txt", kind: "file" }]);
        expect(ranked.entries[0]).not.toHaveProperty("score");
        expect(ranked.truncated).toBe(true);
        for (const kind of [undefined, "directory"] as const) {
          const result = yield* entries.search({
            cwd,
            query: "projects/app",
            limit: 10,
            ...(kind ? { kind } : {}),
          });
          expect(result.entries).toContainEqual({ path: "projects/app", kind: "directory" });
        }
        const files = yield* entries.search({
          cwd,
          query: "projects/app",
          limit: 10,
          kind: "file",
        });
        expect(files.entries).toEqual([{ path: "projects/app/target.txt", kind: "file" }]);
        const images = yield* entries.search({
          cwd,
          query: "projects/app",
          limit: 10,
          imageOnly: true,
        });
        expect(images.entries).toEqual([]);
      }),
    );
    it.effect("searches the replacement of a declared repository at the same path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const child = path.join(cwd, "projects/app");
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/app"]}}');
        yield* writeTextFile(cwd, ".gitignore", "projects/\nprevious-app/\n");
        yield* writeTextFile(child, "old-only.txt");
        yield* git(child, ["init"]);
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        expect((yield* entries.search({ cwd, query: "old-only", limit: 10 })).entries).toEqual([
          { path: "projects/app/old-only.txt", kind: "file" },
        ]);
        yield* fs.rename(child, path.join(cwd, "previous-app"));
        yield* writeTextFile(child, "new-only.txt");
        yield* git(child, ["init"]);
        expect((yield* entries.search({ cwd, query: "new-only", limit: 10 })).entries).toEqual([
          { path: "projects/app/new-only.txt", kind: "file" },
        ]);
      }),
    );
    it.effect("keeps glob case when searching a declared repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/CaseRepo"]}}');
        yield* writeTextFile(cwd, ".gitignore", "projects/\n");
        yield* writeTextFile(cwd, "projects/CaseRepo/README.md");
        yield* writeTextFile(cwd, "projects/CaseRepo/src/Components/Button.tsx");
        yield* git(path.join(cwd, "projects/CaseRepo"), ["init"]);
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const query of ["*README*", "PROJECTS/caserepo/*README*"]) {
          const result = yield* entries.search({ cwd, query, limit: 10, kind: "file" });
          expect(result.entries).toEqual([{ path: "projects/CaseRepo/README.md", kind: "file" }]);
        }
        const result = yield* entries.search({
          cwd,
          query: "projects/CaseRepo/src/Components/*.tsx",
          limit: 10,
          kind: "file",
        });
        expect(result.entries).toEqual([
          { path: "projects/CaseRepo/src/Components/Button.tsx", kind: "file" },
        ]);
      }),
    );
    it.effect("refreshes the normalized root index when repository discovery fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "file.txt");
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* entries.list({ cwd });
        yield* entries.searchContents({
          cwd,
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["../escape"]}}');
        const scan = vi.spyOn(FileFinder.prototype, "scanFilesAsync");
        yield* entries.refresh(`${cwd}/.`);
        expect(scan).toHaveBeenCalledTimes(2);
      }),
    );
    it.effect("discovers only configured direct repository roots and updates membership", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/*"]}}');
        yield* writeTextFile(cwd, ".gitignore", "projects/\n");
        yield* writeTextFile(cwd, "projects/app/src/App.ts", "workspace needle");
        yield* git(path.join(cwd, "projects/app"), ["init"]);
        yield* writeTextFile(cwd, "projects/app/.gitignore", "secret.txt\n");
        yield* writeTextFile(cwd, "projects/app/secret.txt", "workspace needle");
        yield* writeTextFile(cwd, "projects/plain/file.txt");
        yield* writeTextFile(cwd, "elsewhere/other/file.txt");
        yield* git(path.join(cwd, "elsewhere/other"), ["init"]);
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* entries.listRepositories({ cwd });
        expect(result.repositories.map((repo) => repo.path)).toEqual([".", "projects/app"]);
        expect((yield* entries.list({ cwd })).entries).toContainEqual({
          path: "projects/app/src/App.ts",
          kind: "file",
        });
        expect(
          (yield* entries.list({ cwd })).entries.some((entry) => entry.path.endsWith("secret.txt")),
        ).toBe(false);
        expect(
          (yield* entries.search({ cwd, query: "projects/app/src/App.ts", limit: 10 })).entries,
        ).toContainEqual({ path: "projects/app/src/App.ts", kind: "file" });
        expect((yield* entries.search({ cwd, query: "App.ts", limit: 10 })).entries).toContainEqual(
          { path: "projects/app/src/App.ts", kind: "file" },
        );
        const contentResult = yield* entries.searchContents({
          cwd,
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        expect(contentResult.matches.map((match) => match.path)).toEqual([
          "projects/app/src/App.ts",
        ]);
        yield* fs.remove(path.join(cwd, "projects/app"), { recursive: true });
        expect(
          (yield* entries.listRepositories({ cwd })).repositories.map((repo) => repo.path),
        ).toEqual(["."]);
      }),
    );
    it.effect(
      "rejects escaping and recursive configuration instead of reporting a clean workspace",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir();
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["../other"]}}');
          const escaping = yield* entries.listRepositories({ cwd }).pipe(Effect.flip);
          expect(escaping._tag).toBe("WorkspaceRepositoryDiscoveryError");
          yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/**"]}}');
          const recursive = yield* entries.listRepositories({ cwd }).pipe(Effect.flip);
          expect(recursive._tag).toBe("WorkspaceRepositoryDiscoveryError");
        }),
    );
    it.effect(
      "keeps the root's files searchable when the repository configuration is unusable",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ git: true });
          yield* writeTextFile(cwd, "src/index.ts", "workspace needle");
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          for (const config of [
            '{"repositories":{"paths":["projects/**"]}}',
            '{"repositories":{"paths":["../escape"]}}',
            '{"repositories":{"paths":[',
          ]) {
            yield* writeTextFile(cwd, "t3.json", config);
            const error = yield* entries.listRepositories({ cwd }).pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceRepositoryDiscoveryError");
            expect((yield* entries.list({ cwd })).entries).toContainEqual({
              path: "src/index.ts",
              kind: "file",
            });
            expect(
              (yield* entries.search({ cwd, query: "index.ts", limit: 10 })).entries,
            ).toContainEqual({ path: "src/index.ts", kind: "file" });
            const contents = yield* entries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: false,
              wholeWord: false,
              useRegex: false,
            });
            expect(contents.matches.map((match) => match.path)).toEqual(["src/index.ts"]);
          }
        }),
    );
    it.effect(
      "searches workspaces that declare no repositories without discovering repositories through Git",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ git: true });
          yield* writeTextFile(cwd, "src/index.ts", "workspace needle");
          const vcs = yield* VcsProcess.VcsProcess;
          const calls = vi.spyOn(vcs, "run");
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          for (const config of [
            undefined,
            "{}",
            '{"repositories":{}}',
            '{"repositories":{"paths":[],"includeSubmodules":false}}',
          ]) {
            if (config !== undefined) yield* writeTextFile(cwd, "t3.json", config);
            expect(
              (yield* entries.search({ cwd, query: "index.ts", limit: 10 })).entries,
            ).toContainEqual({ path: "src/index.ts", kind: "file" });
            yield* entries.list({ cwd });
            const contents = yield* entries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: false,
              wholeWord: false,
              useRegex: false,
            });
            expect(contents.matches.map((match) => match.path)).toEqual(["src/index.ts"]);
          }
          expect(
            calls.mock.calls.filter(([input]) =>
              input.operation.startsWith("WorkspaceRepositories."),
            ),
          ).toEqual([]);
        }),
    );
    it.effect("reuses repository membership across searches until t3.json changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/app"]}}');
        yield* writeTextFile(cwd, ".gitignore", "projects/\n");
        yield* writeTextFile(cwd, "projects/app/target.txt");
        yield* git(path.join(cwd, "projects/app"), ["init"]);
        yield* writeTextFile(cwd, "projects/other/other.txt");
        yield* git(path.join(cwd, "projects/other"), ["init"]);
        const vcs = yield* VcsProcess.VcsProcess;
        const calls = vi.spyOn(vcs, "run");
        const discoveries = () =>
          calls.mock.calls.filter(([input]) => input.operation === "WorkspaceRepositories.members")
            .length;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(
          (yield* entries.search({ cwd, query: "target.txt", limit: 10, kind: "file" })).entries,
        ).toEqual([{ path: "projects/app/target.txt", kind: "file" }]);
        const first = discoveries();
        expect(first).toBeGreaterThan(0);
        yield* entries.search({ cwd, query: "target", limit: 10 });
        yield* entries.list({ cwd });
        expect(discoveries()).toBe(first);
        yield* writeTextFile(
          cwd,
          "t3.json",
          '{"repositories":{"paths":["projects/app","projects/other"]}}',
        );
        expect(
          (yield* entries.search({ cwd, query: "other.txt", limit: 10, kind: "file" })).entries,
        ).toEqual([{ path: "projects/other/other.txt", kind: "file" }]);
        expect(discoveries()).toBeGreaterThan(first);
      }),
    );
    it.effect(
      "includes linked worktrees, rejects symlink escapes, and reports uninitialized submodules",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ git: true });
          const source = yield* makeTempDir({ git: true });
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          yield* git(source, [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
          ]);
          yield* fs.makeDirectory(path.join(cwd, "projects"));
          yield* git(source, ["worktree", "add", "--detach", path.join(cwd, "projects/task")]);
          yield* fs.symlink(source, path.join(cwd, "projects/escape"));
          yield* writeTextFile(
            cwd,
            "t3.json",
            '{"repositories":{"paths":["projects/*"],"includeSubmodules":true}}',
          );
          yield* writeTextFile(
            cwd,
            ".gitmodules",
            '[submodule "missing"]\n path = packages/missing\n url = https://example.com/missing.git\n',
          );
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          const result = yield* entries.listRepositories({ cwd });
          expect(result.repositories.map((repo) => [repo.path, repo.kind, repo.available])).toEqual(
            [
              [".", "root", true],
              ["packages/missing", "submodule", false],
              ["projects/task", "repository", true],
            ],
          );
        }),
    );
  });

  describe("list", () => {
    it.effect("lists immediate children including ignored and empty directories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        yield* writeTextFile(cwd, "tracked.txt");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env\ntracked.txt\n");
        yield* writeTextFile(cwd, ".env", "secret=value");
        if (platform !== "win32") yield* writeTextFile(cwd, ":(draft).md");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");
        // Git labels only the ignored ancestor of a path it reads literally.
        yield* writeTextFile(cwd, "node_modules/pkg/[id].js");
        yield* writeTextFile(cwd, "src/index.ts");
        yield* fileSystem.makeDirectory(path.join(cwd, "empty"));
        yield* git(cwd, ["init", "sub"]);
        yield* writeTextFile(cwd, "sub/.gitignore", "dist/\n");
        yield* writeTextFile(cwd, "sub/dist/out.js");
        const gitlink = yield* git(cwd, ["hash-object", "tracked.txt"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
        // A nested clone that isn't a submodule keeps the outer repository's ignore rules.
        yield* git(cwd, ["init", "node_modules/pkg"]);
        yield* git(cwd, ["init", "sub/dist"]);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries).toEqual(
          expect.arrayContaining([
            { path: ".env", kind: "file", ignored: true },
            { path: "node_modules", kind: "directory", ignored: true },
            { path: "src", kind: "directory" },
            { path: "empty", kind: "directory" },
            { path: "tracked.txt", kind: "file" },
            ...(platform === "win32" ? [] : [{ path: ":(draft).md", kind: "file" }]),
          ]),
        );
        expect(root.entries.some((entry) => entry.path.includes("/"))).toBe(false);
        expect(root.entries.some((entry) => entry.path === ".git")).toBe(false);
        expect(root.truncated).toBe(false);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "node_modules/pkg" })).toEqual({
          entries: expect.arrayContaining([
            { path: "node_modules/pkg/index.js", kind: "file", ignored: true },
            { path: "node_modules/pkg/[id].js", kind: "file", ignored: true },
          ]),
          truncated: false,
        });
        // Git refuses pathspecs inside a submodule from the outer repository.
        expect((yield* workspaceEntries.list({ cwd, directoryPath: "sub" })).entries).toEqual(
          expect.arrayContaining([
            { path: "sub/.gitignore", kind: "file" },
            { path: "sub/dist", kind: "directory", ignored: true },
          ]),
        );
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "sub/dist" })).toEqual({
          entries: [{ path: "sub/dist/out.js", kind: "file", ignored: true }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "empty" })).toEqual({
          entries: [],
          truncated: false,
        });
      }),
    );

    it.effect("classifies ignored children using their nested repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const child = path.join(cwd, "projects/app");
        yield* fs.makeDirectory(child, { recursive: true });
        yield* git(child, ["init"]);
        yield* writeTextFile(child, ".gitignore", "build/\n");
        yield* writeTextFile(child, "build/output.js");
        yield* writeTextFile(child, "src/index.ts");
        yield* writeTextFile(child, ".gitignore", "build/\n\\[id\\]/\n");
        yield* writeTextFile(child, "i/page.tsx");
        yield* writeTextFile(child, "[id]/page.tsx");
        yield* writeTextFile(child, "[id]/kept.tsx");
        yield* git(child, ["--literal-pathspecs", "add", "-f", "i/page.tsx", "[id]/kept.tsx"]);
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.list({ cwd, directoryPath: "projects/app" });
        expect(result.entries).toEqual(
          expect.arrayContaining([
            { path: "projects/app/build", kind: "directory", ignored: true },
            { path: "projects/app/src", kind: "directory" },
          ]),
        );
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "projects/app/[id]" })).toEqual({
          entries: [
            { path: "projects/app/[id]/kept.tsx", kind: "file" },
            { path: "projects/app/[id]/page.tsx", kind: "file", ignored: true },
          ],
          truncated: false,
        });
      }),
    );

    it.effect("lists symlinks as what they point to, hiding ones that cannot be opened", () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const cwd = yield* makeTempDir({ git: true });
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "real.txt");
        yield* writeTextFile(cwd, "realdir/nested.txt");
        yield* writeTextFile(outside, "outside.txt");
        yield* fileSystem.symlink("real.txt", path.join(cwd, "link.txt"));
        yield* fileSystem.symlink("realdir", path.join(cwd, "linkdir"));
        yield* fileSystem.symlink(outside, path.join(cwd, "outside-link"));
        yield* fileSystem.symlink(".git", path.join(cwd, "git-link"));
        yield* fileSystem.symlink("missing", path.join(cwd, "dangling"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
          { path: "link.txt", kind: "file" },
          { path: "linkdir", kind: "directory" },
          { path: "outside-link", kind: "directory" },
          { path: "real.txt", kind: "file" },
          { path: "realdir", kind: "directory" },
        ]);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "linkdir" })).toEqual({
          entries: [{ path: "linkdir/nested.txt", kind: "file" }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "outside-link" })).toEqual({
          entries: [{ path: "outside-link/outside.txt", kind: "file" }],
          truncated: false,
        });
      }),
    );

    it.effect("rejects directory traversal and git internals", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, ".git/HEAD");
        yield* writeTextFile(outside, "repo/.git/HEAD");
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") {
          yield* fileSystem.symlink(path.join(outside, "repo/.git"), path.join(cwd, "external"));
        }
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const directoryPath of [
          "../",
          outside,
          ".git",
          "missing",
          ...(platform !== "win32" ? ["external"] : []),
        ]) {
          const error = yield* workspaceEntries.list({ cwd, directoryPath }).pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceEntriesReadDirectoryError");
        }
      }),
    );

    it.effect("includes images and other binary files in non-git workspace indexes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const imagePaths = ["photo.png", "photo.jpg", "photo.jpeg"];
        const binaryPaths = [...imagePaths, "document.pdf", "archive.zip", "data.bin"];
        for (const filePath of binaryPaths) {
          yield* writeTextFile(cwd, filePath, "\0binary contents\n");
        }
        yield* writeTextFile(cwd, "notes.txt", "plain text\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const expectedPaths = [...binaryPaths, "notes.txt"].toSorted();
        const listed = yield* workspaceEntries.list({ cwd });
        expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(listed.truncated).toBe(false);

        const searched = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          kind: "file",
        });
        expect(searched.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(searched.truncated).toBe(false);

        const images = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          imageOnly: true,
        });
        expect(images.entries.map((entry) => entry.path).toSorted()).toEqual(imagePaths.toSorted());
        expect(images.truncated).toBe(false);
      }),
    );
  });

  describe("listIgnoredFiles", () => {
    it.effect("lists ignored files with sizes and skips wholly ignored folders", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env*\n");
        yield* writeTextFile(cwd, ".env", "A=1");
        yield* writeTextFile(cwd, "apps/web/index.ts", "y");
        yield* git(cwd, ["add", "apps/web/index.ts"]);
        yield* writeTextFile(cwd, "apps/web/.env.local", "B=22");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js", "x");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(yield* workspaceEntries.listIgnoredFiles({ cwd })).toEqual({
          files: [
            { path: ".env", byteLength: 3 },
            { path: "apps/web/.env.local", byteLength: 4 },
          ],
          truncated: false,
        });
      }),
    );
  });

  describe("search", () => {
    it.effect("applies the file filter before limiting search results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-file-limit-" });
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "src/internal.ts");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "src",
          limit: 1,
          kind: "file",
        });

        // Native ranking can put either matching file first.
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.kind).toBe("file");
        expect(["src/index.ts", "src/internal.ts"]).toContain(result.entries[0]?.path);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("matches glob metacharacters in the query literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-brackets-" });
        yield* writeTextFile(cwd, "src/app/game/[id]/index.tsx");
        yield* writeTextFile(cwd, "src/foo{bar}.ts");
        yield* writeTextFile(cwd, "src/main.ts");
        yield* writeTextFile(cwd, "src/notes.md");
        // Windows does not allow "?" in a file name.
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") yield* writeTextFile(cwd, "docs/What is new?.md");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10 }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path)),
          );

        for (const query of ["game/[i", "game/[id]"]) {
          expect(yield* search(query)).toContain("src/app/game/[id]/index.tsx");
        }
        expect(yield* search("foo{bar}.ts")).toContain("src/foo{bar}.ts");
        if (platform !== "win32") {
          expect(yield* search("what is new?")).toEqual(["docs/What is new?.md"]);
        }
        expect(yield* search("src/ma?n.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/main.ts?")).toEqual([]);
        expect((yield* search("*.{ts,tsx}")).toSorted()).toEqual([
          "src/app/game/[id]/index.tsx",
          "src/foo{bar}.ts",
          "src/main.ts",
        ]);
        expect((yield* search("*.{ts}")).toSorted()).toEqual(["src/foo{bar}.ts", "src/main.ts"]);
        expect(yield* search("src/{main}.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/{foo{bar},notes}.md")).toEqual(["src/notes.md"]);
      }),
    );

    it.effect("keeps the case of glob words, which fff matches case-sensitively", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-glob-case-" });
        yield* writeTextFile(cwd, "README.md");
        yield* writeTextFile(cwd, "src/Components/Button.tsx");
        yield* writeTextFile(cwd, "src/Components/Modal.tsx");
        yield* writeTextFile(cwd, "src/index.ts");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*README*")).toEqual(["README.md"]);
        expect(yield* search("src/Components/*.tsx")).toEqual([
          "src/Components/Button.tsx",
          "src/Components/Modal.tsx",
        ]);
        expect(yield* search("*.TS")).toEqual(["src/index.ts"]);
        expect(yield* search("Readme")).toEqual(["README.md"]);
      }),
    );

    it.effect("excludes gitignored paths for git repositories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".convex/\nconvex/\nignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* writeTextFile(cwd, "ignored.txt", "ignore me");
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "convex/UOoS-l/convex_local_storage/modules/data.json", "{}");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "ignore me");
        yield* writeTextFile(cwd, ".git/configured-excludes", "configured-excluded.txt\n");
        yield* git(cwd, ["config", "core.excludesFile", ".git/configured-excludes"]);
        yield* writeTextFile(cwd, "configured-excluded.txt", "ignore me");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths).not.toContain("ignored.txt");
        expect(paths).not.toContain("info-excluded.txt");
        expect(paths).not.toContain("configured-excluded.txt");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
        expect(paths.some((entryPath) => entryPath.startsWith("convex/"))).toBe(false);
      }),
    );

    it.effect("excludes the .git file of a linked worktree or submodule", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitfile-" });
        const gitDirs = yield* makeTempDir({ prefix: "t3code-workspace-gitdirs-" });
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/root`]);
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/sub`, "vendor/sub"]);
        yield* writeTextFile(cwd, ".gitmodules", "");
        yield* writeTextFile(cwd, "vendor/sub/lib.ts", "export {};");

        const result = yield* searchWorkspaceEntries({ cwd, query: "git", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain(".gitmodules");
        expect(paths).not.toContain(".git");
        expect(paths).not.toContain("vendor/sub/.git");
      }),
    );

    it.effect("retries the worktree listing without -z only on a Git usage error", () =>
      Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listings: Array<ReadonlyArray<string>> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              if (input.operation !== "WorkspaceEntries.listWorktrees") {
                return vcsProcess.run(input);
              }
              listings.push(input.args);
              return input.args.includes("-z")
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(129),
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );

        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-nested-wt-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");

        const result = yield* searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
          Effect.provide(workspaceEntriesLayer),
        );

        expect(result.entries).toContainEqual({ path: ".worktrees/x/src/only.ts", kind: "file" });
        expect(listings).toEqual([
          ["worktree", "list", "--porcelain", "-z"],
          ["worktree", "list", "--porcelain"],
        ]);
      }),
    );

    it.effect("finds pasted paths that already name a nested worktree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/xyz"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");
        yield* writeTextFile(cwd, ".worktrees/xyz/src/only.ts");
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search(".worktrees/x/src/only.ts")).toEqual([".worktrees/x/src/only.ts"]);

        expect(
          yield* search(String.raw`.worktrees\x\src\only.ts`).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          ),
        ).toEqual([".worktrees/x/src/only.ts"]);

        // A pasted POSIX path can contain a literal backslash and must not select its slash sibling.
        if (!(yield* HostProcess.isWindows)) {
          const literal = String.raw`src/back\slash.ts`;
          yield* writeTextFile(cwd, `.worktrees/x/${literal}`);
          yield* writeTextFile(cwd, ".worktrees/x/src/back/slash.ts");
          expect(yield* search(literal)).toEqual([`.worktrees/x/${literal}`]);
        }
        // `x` holds a `.worktrees/x` directory of its own, absent from the parent.
        yield* writeTextFile(cwd, ".worktrees/x/.worktrees/x/inner.ts");
        expect(yield* search(".worktrees/x/inner.ts")).toEqual([
          ".worktrees/x/.worktrees/x/inner.ts",
        ]);
        expect(yield* search("src/only.ts")).toEqual([
          ".worktrees/x/src/only.ts",
          ".worktrees/xyz/src/only.ts",
        ]);
      }),
    );

    it.effect("lists worktrees once outside a Git repository", () =>
      Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listings: Array<VcsProcess.VcsProcessInput> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              if (input.operation === "WorkspaceEntries.listWorktrees") {
                listings.push(input);
              }
              return vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-no-repo-" });

        yield* searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
          Effect.provide(workspaceEntriesLayer),
        );

        expect(listings).toHaveLength(1);
      }),
    );

    it.effect("asks Git for nested worktrees only when the checkout may have some", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listedIn: Array<string> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              // Count only the first `-z` call; pre-2.36 Git retries without it.
              if (
                input.operation === "WorkspaceEntries.listWorktrees" &&
                input.args.includes("-z")
              ) {
                listedIn.push(input.cwd);
              }
              return vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );
        const search = (cwd: string) =>
          searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
            Effect.map((result) => result.entries),
            Effect.provide(workspaceEntriesLayer),
          );
        const cwd = yield* makeTempDir({ git: true });
        const realCwd = yield* fileSystem.realPath(cwd);
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\nwt/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);

        expect(yield* search(cwd)).toEqual([]);
        expect(listedIn).toEqual([]);

        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");
        expect(yield* search(cwd)).toEqual([{ path: ".worktrees/x/src/only.ts", kind: "file" }]);
        expect(listedIn).toEqual([realCwd]);

        // Git skips an inner `.git` without HEAD and objects and finds the parent repository.
        const inner = (yield* Path.Path).join(cwd, "sub");
        yield* writeTextFile(inner, ".gitignore", "wt/\n");
        yield* writeTextFile(inner, ".git/refs/heads/main");
        yield* git(cwd, ["worktree", "add", "sub/wt"]);
        yield* writeTextFile(inner, "wt/src/only.ts");
        expect(yield* search(inner)).toEqual([{ path: "wt/src/only.ts", kind: "file" }]);
        expect(listedIn).toEqual([realCwd, yield* fileSystem.realPath(inner)]);
      }),
    );

    it.effect("indexes symlinked files and directories inside the workspace", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src", path.join(cwd, "src-link"));
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        const symlinkEntries = [
          { kind: "directory", path: "src-link" },
          { kind: "file", path: "index-link.ts" },
        ];

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entry of symlinkEntries) {
          expect(searched.entries).toContainEqual(expect.objectContaining(entry));
          expect(listed.entries).toContainEqual(expect.objectContaining(entry));
        }
      }),
    );

    it.effect("finds a path inside a gitignored nested git worktree only by its exact path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-worktree-", git: true });
        const env = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "init"], env);
        yield* git(cwd, ["worktree", "add", "-b", "x", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/foo.py", "print(1)");
        const expected = [".worktrees/x/src/foo.py"];
        // Windows file names cannot contain a newline.
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* git(cwd, ["worktree", "add", "--detach", ".worktrees/line\nname"]);
          yield* writeTextFile(cwd, ".worktrees/line\nname/src/foo.py", "print(2)");
          expected.unshift(".worktrees/line\nname/src/foo.py");
        }

        const exact = yield* searchWorkspaceEntries({
          cwd,
          query: "src/foo.py",
          limit: 25,
          kind: "file",
        });
        expect(exact.entries.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual(
          expected.map((path) => ({ path, kind: "file" })),
        );

        const partial = yield* searchWorkspaceEntries({ cwd, query: "src/fo", limit: 25 });
        for (const path of expected) {
          expect(partial.entries.map((entry) => entry.path)).not.toContain(path);
        }
        const path = yield* Path.Path;
        const nested = path.join(cwd, "projects/app");
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/app"]}}');
        yield* writeTextFile(nested, ".gitignore", ".worktrees/\n");
        yield* git(nested, ["init"]);
        yield* git(nested, ["add", ".gitignore"]);
        yield* git(nested, ["commit", "-m", "init"], env);
        yield* git(nested, ["worktree", "add", "-b", "nested", ".worktrees/nested"]);
        yield* writeTextFile(nested, ".worktrees/nested/src/Bar.py", "print(2)");
        for (const query of ["src/Bar.py", "projects/app/src/Bar.py"]) {
          const result = yield* searchWorkspaceEntries({ cwd, query, limit: 25, kind: "file" });
          expect(result.entries).toEqual([
            { path: "projects/app/.worktrees/nested/src/Bar.py", kind: "file" },
          ]);
        }

        // The composer sends `@./src/foo.py` as written; the index already drops the `./`.
        const dotted = yield* searchWorkspaceEntries({
          cwd,
          query: "./src/foo.py",
          limit: 25,
          kind: "file",
        });
        expect(dotted.entries.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual(
          expected.map((path) => ({ path, kind: "file" })),
        );
      }),
    );

    it.effect("releases an index nobody searched within the idle timeout on refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-idle-refresh-", git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "projects/app/src/index.ts");
        yield* writeTextFile(cwd, "t3.json", '{"repositories":{"paths":["projects/app"]}}');
        yield* git(path.join(cwd, "projects/app"), ["init"]);
        let rescans = 0;
        let destroyed = 0;
        const createFinder = FileFinder.create.bind(FileFinder);
        vi.spyOn(FileFinder, "create").mockImplementation((options) => {
          const created = createFinder(options);
          if (created.ok) {
            const finder = created.value;
            const scanFilesAsync = finder.scanFilesAsync.bind(finder);
            finder.scanFilesAsync = () => {
              rescans += 1;
              return scanFilesAsync();
            };
            const destroy = finder.destroy.bind(finder);
            finder.destroy = () => {
              destroyed += 1;
              destroy();
            };
          }
          return created;
        });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* TestClock.adjust("1 hour");
        yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 });

        // Recently searched member indexes refresh; after the passive window they retire.
        yield* TestClock.adjust("30 seconds");
        yield* workspaceEntries.refresh(cwd, "passive");
        expect(rescans).toBe(2);
        for (let run = 0; run < 3; run++) {
          yield* TestClock.adjust("6 minutes");
          yield* workspaceEntries.refresh(cwd, "passive");
          yield* workspaceEntries.refresh(cwd, "passive");
        }

        expect({ rescans, destroyed }).toEqual({ rescans: 2, destroyed: 2 });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("filters symlinked files by glob, exclusion, and multi-word queries like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-globs-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        yield* fileSystem.symlink("index.ts", path.join(cwd, "src/nested-link.ts"));
        const longLink = `${"a".repeat(200)}.md`;
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, longLink));
        yield* writeTextFile(cwd, "keep.txt", "");
        yield* writeTextFile(cwd, "图.md", "");
        yield* fileSystem.symlink("图.md", path.join(cwd, "表.md"));
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 100, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("**/nested-link.ts")).toEqual(["src/nested-link.ts"]);
        expect(yield* search("*.ts !/src/")).toEqual(["index-link.ts"]);
        expect(yield* search("*.{ts}")).toContain("index-link.ts");
        expect(yield* search("*.ts !src/nested-link.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
        ]);
        expect(yield* search("*.ts !{i,q}{n,q}{d,q}{e,q}{x,q}{-,q}{l,q}*")).toEqual([
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("!*.{ts}")).toEqual(
          [longLink, "keep.txt", "图.md", "表.md"].toSorted(),
        );
        expect(yield* search("!*.{ts,md}")).toEqual(["keep.txt"]);
        // fff's `?` is one UTF-8 byte, so these three-byte names need three.
        expect(yield* search("???.md")).toEqual(["图.md", "表.md"].toSorted());
        expect(yield* search("?.md")).toEqual([]);
        expect(yield* search("link index")).toContain("index-link.ts");
        expect(yield* search("*.ts link nested")).toEqual(["src/nested-link.ts"]);
        // A backtracking regex would stall the server on this pattern against the long link.
        expect(yield* search(`${"*a".repeat(12)}*b`)).toEqual([]);
        expect(yield* search(`*${"{".repeat(20_000)}a${"}".repeat(20_000)}`)).toEqual([]);
      }),
    );

    it.effect("keeps a short bang word as text for symlinked files like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-bang-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "wow!!.ts"));

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "!!",
          limit: 100,
          kind: "file",
        });
        expect(result.entries.map((entry) => entry.path)).toContain("wow!!.ts");
      }),
    );
  });

  describe("searchContents", () => {
    it.effect("returns content matches with file paths, line numbers, and ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-search-" });
        yield* writeTextFile(
          cwd,
          "src/shapes.ts",
          "export const square = 4;\nexport const Square = 16;\nexport const squareSize = 8;\n",
        );
        yield* writeTextFile(cwd, "src/other.ts", "const circle = true;\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches.map((match) => [match.path, match.lineNumber])).toEqual([
          ["src/shapes.ts", 1],
          ["src/shapes.ts", 2],
        ]);
        expect(result.matches[0]?.matchRanges).toEqual([{ start: 13, end: 19 }]);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("honors case sensitivity and gitignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-ignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "square\nSquare\n");
        yield* writeTextFile(cwd, "ignored.txt", "Square\n");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "Square\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ path: "src/keep.ts", lineNumber: 2 });
      }),
    );

    it.effect("searches an invalid regex literally without matching case", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-invalid-regex-" });
        yield* writeTextFile(cwd, "src/calls.ts", "call(Foo(bar));\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo(",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.regexFallbackError).toBeDefined();
        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/calls.ts",
            lineNumber: 1,
            matchRanges: [{ start: 5, end: 9 }],
          }),
        ]);
      }),
    );

    it.effect("serves content search once a first scan that outlasted the wait finishes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-slow-scan-" });
        yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
        // Real finders; only the initial wait and the progress it reads report a scan still running.
        let scanning = true;
        let finders = 0;
        let settle = (): Promise<unknown> => Promise.resolve();
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(
            Layer.succeed(WorkspaceSearchIndex.FileFinderCreate, (options) => {
              const created = FileFinder.create(options);
              if (!created.ok) return created;
              const finder = created.value;
              finders += 1;
              const waitForIndexReady = finder.waitForIndexReady.bind(finder);
              settle = () => waitForIndexReady(15_000);
              finder.waitForIndexReady = (timeoutMs) =>
                scanning
                  ? Promise.resolve({ ok: true, value: false })
                  : waitForIndexReady(timeoutMs);
              const getScanProgress = finder.getScanProgressAsync.bind(finder);
              finder.getScanProgressAsync = async () => {
                const progress = await getScanProgress();
                return scanning && progress.ok
                  ? {
                      ok: true,
                      value: { ...progress.value, isScanning: true, isWarmupComplete: false },
                    }
                  : progress;
              };
              return created;
            }),
          ),
        );

        const { whileScanning, afterScan } = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const searchNeedle = workspaceEntries
            .searchContents({
              cwd,
              query: "needle",
              limit: 100,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            })
            .pipe(
              Effect.map((result): unknown => result.matches.map((match) => match.path)),
              Effect.catchTags({
                WorkspaceSearchIndexScanTimedOut: (error) => Effect.succeed<unknown>(error._tag),
              }),
            );

          const whileScanning = yield* Effect.all([searchNeedle, searchNeedle], {
            concurrency: "unbounded",
          });
          scanning = false;
          yield* Effect.promise(() => settle());
          const afterScan = yield* searchNeedle;
          return { whileScanning, afterScan };
        }).pipe(Effect.provide(workspaceEntriesLayer));

        expect({ whileScanning, afterScan, finders }).toEqual({
          whileScanning: ["WorkspaceSearchIndexScanTimedOut", "WorkspaceSearchIndexScanTimedOut"],
          afterScan: ["src/notes.ts"],
          finders: 1,
        });
      }),
    );

    it.effect(
      "retires inactive search variants on passive refresh while keeping active ones live",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ prefix: "t3code-workspace-passive-retire-" });
          yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
          const rescans = { paths: 0, content: 0 };
          const destroyed = { paths: 0, content: 0 };
          const workspaceEntriesLayer = Layer.effect(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.make,
          ).pipe(
            Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
            Layer.provide(
              Layer.succeed(WorkspaceSearchIndex.FileFinderCreate, (options) => {
                const created = FileFinder.create(options);
                if (!created.ok) return created;
                const variant = options.disableContentIndexing ? "paths" : "content";
                const finder = created.value;
                const scanFilesAsync = finder.scanFilesAsync.bind(finder);
                finder.scanFilesAsync = () => {
                  rescans[variant] += 1;
                  return scanFilesAsync();
                };
                const destroy = finder.destroy.bind(finder);
                finder.destroy = () => {
                  destroyed[variant] += 1;
                  destroy();
                };
                return created;
              }),
            ),
          );

          const observed = yield* Effect.gen(function* () {
            const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
            yield* TestClock.adjust("1 hour");
            yield* workspaceEntries.search({ cwd, query: "notes", limit: 10 });
            yield* workspaceEntries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            });

            // Both variants stay live inside the active window.
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");

            // Keep `paths` active while `content` goes past the 2-minute passive window.
            yield* workspaceEntries.search({ cwd, query: "notes", limit: 10 });
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");

            // Explicit refresh still refreshes a live index past the 2-minute passive window.
            yield* TestClock.adjust("3 minutes");
            yield* workspaceEntries.refresh(cwd);

            // A subsequent passive refresh retires `paths` once inactive, and later passive refreshes no-op.
            yield* workspaceEntries.refresh(cwd, "passive");
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");
            const beforeRebuild = {
              rescans: { ...rescans },
              destroyed: { ...destroyed },
            };

            // A retired variant rebuilds cleanly on the next search.
            yield* writeTextFile(cwd, "src/later.ts", "const needle = 2;\n");
            const rebuilt = yield* workspaceEntries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            });
            return {
              ...beforeRebuild,
              afterRebuild: rebuilt.matches.map((match) => match.path).toSorted(),
            };
          }).pipe(Effect.provide(Layer.provideMerge(workspaceEntriesLayer, TestClock.layer())));

          expect(observed).toEqual({
            rescans: { paths: 3, content: 1 },
            destroyed: { paths: 1, content: 1 },
            afterRebuild: ["src/later.ts", "src/notes.ts"],
          });
        }),
    );
  });

  describe("browse", () => {
    it.effect("shows dot directories in directory mode and hidden-prefix mode", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hidden-" });
        yield* writeTextFile(cwd, ".config/settings.json", "{}");
        yield* writeTextFile(cwd, "config/settings.json", "{}");
        const cwdWithSeparator = yield* appendSeparator(cwd);

        const directoryResult = yield* workspaceEntries.browse({
          partialPath: cwdWithSeparator,
        });
        const hiddenPrefixResult = yield* workspaceEntries.browse({
          partialPath: `${cwdWithSeparator}.c`,
        });

        expect(directoryResult.entries.map((entry) => entry.name)).toEqual([".config", "config"]);
        expect(hiddenPrefixResult).toEqual({
          parentPath: cwd,
          entries: [{ name: ".config", fullPath: path.join(cwd, ".config") }],
        });
      }),
    );

    it.effect("orders directories with numeric-aware names", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-order-" });
        yield* writeTextFile(cwd, "item10/a.txt", "");
        yield* writeTextFile(cwd, "item2/a.txt", "");
        yield* writeTextFile(cwd, "item1/a.txt", "");

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries.map((entry) => entry.name)).toEqual(["item1", "item2", "item10"]);
      }),
    );

    it.effect("lists symlinks to directories under their link path", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-symlink-" });
        const externalTarget = yield* makeTempDir({
          prefix: "t3code-workspace-browse-symlink-target-",
        });
        yield* writeTextFile(cwd, "real-dir/readme.md", "hi");
        yield* writeTextFile(cwd, "plain.txt", "hi");

        yield* fileSystem.symlink(externalTarget, path.join(cwd, "personal"));
        yield* fileSystem.symlink(path.join(cwd, "plain.txt"), path.join(cwd, "file-link"));
        yield* fileSystem.symlink(path.join(cwd, "does-not-exist"), path.join(cwd, "broken-link"));

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries).toEqual([
          { name: "personal", fullPath: path.join(cwd, "personal") },
          { name: "real-dir", fullPath: path.join(cwd, "real-dir") },
        ]);
      }),
    );
  });
});

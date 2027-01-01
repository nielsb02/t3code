import { AuthSourceControlWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PullRequestOperationError, type PullRequestRef } from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";
import * as SessionAtoms from "./session.ts";
import {
  PrimaryConnectionTarget,
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import { PullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createPullRequestEnvironmentAtoms } from "./pullRequests.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";

const trustedRouting = {
  get: () => Effect.succeed("read-write" as const),
  changes: Stream.empty,
  set: () => Effect.void,
  forget: () => Effect.void,
};

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client: {
      ...client,
      [WS_METHODS.pullRequestsInvalidate]:
        client[WS_METHODS.pullRequestsInvalidate] ?? (() => Effect.void),
    },
    initialConfig: client[WS_METHODS.serverGetConfig]?.({}).pipe(Effect.orDie) ?? Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    socketOpened: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeTestRuntime = Effect.fn("makeTestRuntime")(function* (
  client: WsRpcProtocolClient,
  localClient?: WsRpcProtocolClient,
  localOrigin = false,
  onAnswer: Parameters<typeof createPullRequestEnvironmentAtoms>[1] = {},
  queryStore: typeof EnvironmentQueryStore.Service = null,
  diffLoader: PullRequestDiffLoader.PullRequestDiffLoader["Service"] = {
    load: () => Effect.die("unused"),
  },
  routingPermissions?: typeof PullRequestRoutingPermissions.Service,
) {
  const originTarget = localOrigin
    ? new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://localhost:3774",
        wsBaseUrl: "ws://localhost:3774",
      })
    : TARGET;
  const connectionState: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: originTarget,
    state: yield* SubscriptionRef.make(connectionState),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const localTarget = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("local-environment"),
    label: "Local environment",
    httpBaseUrl: "http://localhost:3773",
    wsBaseUrl: "ws://localhost:3773",
  });
  const localSupervisor = {
    ...supervisor,
    target: localTarget,
    session: yield* SubscriptionRef.make(Option.some(session(localClient ?? client))),
  };
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map([
        [
          originTarget.environmentId,
          { target: originTarget, profile: Option.none(), enabled: true },
        ],
        ...(localClient === undefined
          ? []
          : [
              [
                localTarget.environmentId,
                { target: localTarget, profile: Option.none(), enabled: true },
              ] as const,
            ]),
      ]),
    ),
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        environmentId === localTarget.environmentId ? localSupervisor : supervisor,
      ),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
        initialConfig: () => Stream.succeed(Option.none()),
        preparedConnection: () => SubscriptionRef.changes(supervisor.prepared),
        transportSession: () => SubscriptionRef.changes(supervisor.session),
        sessionGeneration: () => Stream.succeed(1),
        authorize: () => Effect.void,
      }),
      PullRequestRefreshes.layer,
      Layer.succeed(PullRequestDiffLoader.PullRequestDiffLoader, diffLoader),
      Layer.succeed(EnvironmentQueryStore, queryStore),
      ...(routingPermissions === undefined
        ? []
        : [Layer.succeed(PullRequestRoutingPermissions, routingPermissions)]),
    ).pipe(
      Layer.provideMerge(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      ),
    ),
  );
  const atoms = createPullRequestEnvironmentAtoms(runtime, onAnswer);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return { runtime, atoms, registry, environmentRegistry, supervisor, localSupervisor };
});

it.live.each([
  { label: "inferred", workspace: { threadId: ThreadId.make("origin-thread") } },
  {
    label: "projects/app",
    workspace: { threadId: ThreadId.make("origin-thread"), repositoryPath: "projects/app" },
  },
])("keeps $label workspace scope on the origin when routing", ({ workspace }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sourceInputs: PullRequestRef[] = [];
      const alternateInputs: PullRequestRef[] = [];
      const invalidations: { local: boolean; reference?: PullRequestRef }[] = [];
      let alternateAccount = "123";
      const failure = new PullRequestOperationError({
        operation: "summary",
        detail: "Source host unreachable",
      });
      const clientFor = (local: boolean) =>
        ({
          [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
            Effect.succeed({
              host: "github.com",
              provider: "github",
              viewer: "octocat",
              accountId: local ? alternateAccount : "123",
            }),
          [WS_METHODS.pullRequestsSummary]: (input: PullRequestRef) => {
            (local ? alternateInputs : sourceInputs).push(input);
            return local && input.workspace === undefined
              ? Effect.succeed({
                  projectId: input.projectId,
                  repository: input.repository,
                  number: input.number,
                  state: "merged",
                })
              : Effect.fail(failure);
          },
          [WS_METHODS.pullRequestsRunAction]: (input: PullRequestRef) => {
            (local ? alternateInputs : sourceInputs).push(input);
            return local && input.workspace !== undefined ? Effect.fail(failure) : Effect.void;
          },
          [WS_METHODS.pullRequestsInvalidate]: ({ reference }: { reference?: PullRequestRef }) =>
            Effect.sync(() => {
              invalidations.push({ local, ...(reference ? { reference } : {}) });
            }),
        }) as unknown as WsRpcProtocolClient;
      const { environmentRegistry, supervisor } = yield* makeTestRuntime(
        clientFor(false),
        clientFor(true),
      );
      const reference = {
        projectId: ProjectId.make("origin-project"),
        host: "github.com",
        repository: "org/app",
        number: 7,
        workspace,
      };
      yield* Effect.gen(function* () {
        const route = createPullRequestRouter();
        const summary = yield* route(WS_METHODS.pullRequestsSummary, reference);
        expect(summary.state).toBe("merged");
        yield* route(WS_METHODS.pullRequestsRunAction, { ...reference, action: "merge" });
        alternateAccount = "other";
        yield* route(WS_METHODS.pullRequestsRunAction, { ...reference, action: "close" });
        yield* route(WS_METHODS.pullRequestsInvalidate, { reference });
        expect(sourceInputs).toHaveLength(1);
        expect(sourceInputs[0]).toMatchObject({ action: "close" });
        expect(sourceInputs.every((input) => input.workspace === workspace)).toBe(true);
        expect(alternateInputs).toHaveLength(2);
        expect(alternateInputs.every((input) => !("workspace" in input))).toBe(true);
        expect(invalidations.some((input) => input.local && input.reference !== undefined)).toBe(
          true,
        );
        expect(
          invalidations
            .filter((input) => input.local)
            .every((input) => input.reference?.workspace === undefined),
        ).toBe(true);
        expect(
          invalidations.some((input) => !input.local && input.reference?.workspace === workspace),
        ).toBe(true);
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
    }),
  ),
);

it.live("invalidates every origin thread scope after a routed PR mutation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let sourceAvailable = false;
      let state = "open";
      const sourceCache = new Map([
        ["one", "open"],
        ["two", "open"],
      ]);
      const clientFor = (local: boolean) =>
        ({
          [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
            Effect.succeed({
              host: "github.com",
              provider: "github",
              viewer: "octocat",
              accountId: "123",
            }),
          [WS_METHODS.pullRequestsSummary]: (input: PullRequestRef) =>
            local || sourceAvailable
              ? Effect.succeed({
                  projectId: input.projectId,
                  repository: input.repository,
                  number: input.number,
                  state: local
                    ? state
                    : (sourceCache.get(input.workspace?.threadId ?? "") ?? state),
                })
              : Effect.never,
          [WS_METHODS.pullRequestsRunAction]: () =>
            Effect.sync(() => {
              state = "merged";
            }),
          [WS_METHODS.pullRequestsInvalidate]: ({ reference }: { reference?: PullRequestRef }) =>
            Effect.sync(() => {
              if (!local && reference?.workspace !== undefined)
                sourceCache.delete(reference.workspace.threadId);
            }),
        }) as unknown as WsRpcProtocolClient;
      const { environmentRegistry, supervisor } = yield* makeTestRuntime(
        clientFor(false),
        clientFor(true),
      );
      const references = ["one", "two"].map((id) => ({
        projectId: ProjectId.make("origin-project"),
        host: "github.com",
        repository: "org/app",
        number: 7,
        workspace: { threadId: ThreadId.make(id) },
      }));
      yield* Effect.gen(function* () {
        const route = createPullRequestRouter();
        for (const reference of references)
          expect((yield* route(WS_METHODS.pullRequestsSummary, reference)).state).toBe("open");
        yield* route(WS_METHODS.pullRequestsRunAction, { ...references[0]!, action: "merge" });
        sourceAvailable = true;
        for (const reference of references)
          expect((yield* route(WS_METHODS.pullRequestsSummary, reference)).state).toBe("merged");
        sourceAvailable = false;
        sourceCache.set("one", "merged");
        sourceCache.set("two", "merged");
        state = "closed";
        yield* route(WS_METHODS.pullRequestsInvalidate, { reference: references[0]! });
        sourceAvailable = true;
        for (const reference of references)
          expect((yield* route(WS_METHODS.pullRequestsSummary, reference)).state).toBe("closed");
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
    }),
  ),
);

it.effect("keeps workspace reads and cached edits isolated to their thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const grantedSessions = Atom.family((_id: EnvironmentId) =>
        Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
          AsyncResult.success({
            authenticated: true,
            auth: {
              policy: "remote-reachable" as const,
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "test",
            },
            scopes: [AuthSourceControlWriteScope],
          }),
        ),
      );

      const realSessions = SessionAtoms.createEnvironmentSessionAtoms;
      using _sessions = vi
        .spyOn(SessionAtoms, "createEnvironmentSessionAtoms")
        .mockImplementation((runtime) => ({
          ...realSessions(runtime),
          sessionStateAtom: grantedSessions,
        }));
      const client = {
        [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.never,
        [WS_METHODS.pullRequestsDetail]: (input: PullRequestRef) =>
          Effect.succeed({
            title: input.workspace?.threadId ?? "wrapper",
            labels: [],
          }),
        [WS_METHODS.pullRequestsSetLabels]: () => Effect.void,
      } as unknown as WsRpcProtocolClient;
      const { atoms, registry } = yield* makeTestRuntime(client);
      const target = {
        environmentId: TARGET.environmentId,
        input: {
          projectId: ProjectId.make("project-1"),
          host: "github.example.com",
          repository: "org/app",
          number: 7,
          workspace: { threadId: ThreadId.make("one") },
        },
      };
      const first = atoms.detail(target);
      const second = atoms.detail({
        ...target,
        input: { ...target.input, workspace: { threadId: ThreadId.make("two") } },
      });
      const explicit = atoms.detail({
        ...target,
        input: {
          ...target.input,
          workspace: { threadId: ThreadId.make("one"), repositoryPath: "projects/app" },
        },
      });
      const unmounts = [first, second, explicit].map((atom) => registry.mount(atom));
      yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((unmount) => unmount())));
      expect(
        (yield* AtomRegistry.getResult(registry, first, { suspendOnWaiting: true })).title,
      ).toBe("one");
      expect(
        (yield* AtomRegistry.getResult(registry, second, { suspendOnWaiting: true })).title,
      ).toBe("two");
      expect(
        (yield* AtomRegistry.getResult(registry, explicit, { suspendOnWaiting: true })).title,
      ).toBe("one");
      const added = yield* Effect.exit(
        atoms.setLabels.run(registry, {
          ...target,
          input: { ...target.input, labels: ["new"], applied: true },
        }),
      );
      expect(added._tag).toBe("Success");
      expect((yield* AtomRegistry.getResult(registry, first)).labels).toEqual([
        { name: "new", color: null },
      ]);
      expect((yield* AtomRegistry.getResult(registry, second)).labels).toEqual([]);
      expect((yield* AtomRegistry.getResult(registry, explicit)).labels).toEqual([]);
    }),
  ),
);

import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe } from "vite-plus/test";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

it("keeps a new fork across a restart when the old fork's removal lands late", async () => {
  const stored = new Map<string, string>();
  const removal = Promise.withResolvers<void>();
  const removals: Array<Promise<void>> = [];
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => {
      const removed = removal.promise.then(() => void stored.delete(key));
      removals.push(removed);
      return removed;
    },
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const started = { targetThreadId: ThreadId.make("old"), commandId: CommandId.make("old-fork") };
  const fork = { targetThreadId: ThreadId.make("new"), commandId: CommandId.make("new-fork") };

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, started);
  forks.readReusable(parent, () => ({ latestRun: {}, latestUserMessageAt: null }));
  forks.write(parent, fork);
  removal.resolve();
  await Promise.all(removals);

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, () => null)).toEqual(fork);
});

it("keeps cleared forks cleared across a restart when the first removal fails", async () => {
  const stored = new Map<string, string>();
  const firstRemoval = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  let removals = 0;
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: async (key: string) => {
      removals += 1;
      if (removals === 1) await firstRemoval.promise;
      stored.delete(key);
      removed.resolve();
    },
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const first = { targetThreadId: ThreadId.make("first"), commandId: CommandId.make("first-fork") };
  const second = {
    targetThreadId: ThreadId.make("second"),
    commandId: CommandId.make("second-fork"),
  };

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, first);
  forks.clear(parent, first.commandId);
  forks.write(parent, second);
  forks.clear(parent, second.commandId);
  firstRemoval.reject(new Error("delete failed"));
  await removed.promise;

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, () => null)).toBeNull();
});

it("stores a new fork before it is sent while the old fork's removal is pending", async () => {
  const stored = new Map<string, string>();
  const removal = Promise.withResolvers<void>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => removal.promise.then(() => void stored.delete(key)),
  };
  const parent = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent"),
  };
  const started = { targetThreadId: ThreadId.make("old"), commandId: CommandId.make("old-fork") };
  const fork = { targetThreadId: ThreadId.make("new"), commandId: CommandId.make("new-fork") };
  const readShell = (threadId: ThreadId) =>
    threadId === started.targetThreadId ? { latestRun: {}, latestUserMessageAt: null } : null;

  const forks = makeUnconfirmedSideChatForks(() => storage);
  forks.write(parent, started);
  forks.readReusable(parent, readShell);
  const written = forks.write(parent, fork);
  removal.resolve();
  await written;

  const afterRestart = makeUnconfirmedSideChatForks(() => storage);
  expect(afterRestart.readReusable(parent, readShell)).toEqual(fork);
});

function setup() {
  const values = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  });
  const parent = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("parent") };
  return { storage, parent };
}

describe("unconfirmed side chat source points", () => {
  it("reuses the selected response after reload without reusing it for another response or latest", () => {
    const { storage, parent } = setup();
    const selected = { ...parent, runId: RunId.make("selected") };
    const other = { ...parent, runId: RunId.make("other") };
    const fork = { targetThreadId: ThreadId.make("side"), commandId: CommandId.make("fork") };
    makeUnconfirmedSideChatForks(storage).write(selected, fork);
    const reloaded = makeUnconfirmedSideChatForks(storage);
    expect(reloaded.readReusable(other, () => null)).toBeNull();
    expect(reloaded.readReusable(parent, () => null)).toBeNull();
    expect(reloaded.readReusable(selected, () => null)).toEqual(fork);
  });

  it("drops a started selected fork while preserving the latest-point retry", () => {
    const { storage, parent } = setup();
    const selected = { ...parent, runId: RunId.make("selected") };
    const latest = {
      targetThreadId: ThreadId.make("latest"),
      commandId: CommandId.make("latest-fork"),
    };
    const forks = makeUnconfirmedSideChatForks(storage);
    forks.write(parent, latest);
    forks.write(selected, {
      targetThreadId: ThreadId.make("side"),
      commandId: CommandId.make("fork"),
    });
    expect(
      forks.readReusable(selected, () => ({ latestRun: {}, latestUserMessageAt: null })),
    ).toBeNull();
    const reloaded = makeUnconfirmedSideChatForks(storage);
    expect(reloaded.readReusable(selected, () => null)).toBeNull();
    expect(reloaded.readReusable({ ...parent, runId: null }, () => null)).toEqual(latest);
  });
});

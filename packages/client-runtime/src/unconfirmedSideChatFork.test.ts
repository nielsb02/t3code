import { CommandId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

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

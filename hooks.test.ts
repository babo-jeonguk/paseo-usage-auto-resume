import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "./index.server";

// COMPAT(serverPaseo): at floor >= v0.23.0 supply server.paseo and drop the two attachment-only hooks from this expectation.
test("server entry registers all lifecycle hooks through addHook and removes them on cleanup", () => {
  const hooks: string[] = [];
  const stopped: string[] = [];
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready" as const, revision: "1", values: {} }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name: string) => {
      hooks.push(name);
      return () => {
        stopped.push(name);
      };
    },
    on: () => {
      throw new Error("deprecated server.on must not be called");
    },
    before: () => {
      throw new Error("deprecated server.before must not be called");
    },
  } as unknown as PluginServerContext;

  const cleanup = contribute(server);
  try {
    assert.deepEqual([...hooks].sort(), [
      "agent.archive.after",
      "agent.close.after",
      "agent.create.after",
      "agent.open.before",
      "agent.permission.before",
      "agent.turn.after",
      "agent.turn.before",
    ]);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
  assert.deepEqual([...stopped].sort(), [...hooks].sort());
});

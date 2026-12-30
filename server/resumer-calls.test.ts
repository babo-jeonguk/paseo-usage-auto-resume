import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../shared/settings";
import type { ResumeJob } from "./reservations/reservation-row";
import { routeFingerprint } from "./session/session-launch";
import { AccountDenied } from "./paseo/access";
import { ended, failed, NOW, PROMPTED, STOPPED, world, type Flow, type World } from "./test-flows";
import { trustedGatewayIdentity } from "./accounts/trusted-gateway";

// On the way to a send, a read added, dropped or moved can let a continue go twice or to the wrong conversation, so
// those traces are compared whole.

const LIMIT = "You've hit your usage limit. Try again in 2 hours.";
const GATEWAY = "https://gateway.example/v1";

type Given = Partial<World> & { rows?: ResumeJob[] };
const settings = (fields: Partial<ProviderSettings>): ProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  ...fields,
});
const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: NOW.toISOString(),
  baseline: PROMPTED,
  stoppedAt: STOPPED,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const says = (text: string): AgentTimelineItem[] => [
  { type: "user_message", text: "Go" },
  { type: "assistant_message", text },
];

const ROUTE = routeFingerprint(GATEWAY);
const ON_GATEWAY: Given = {
  agents: { a1: { provider: "claude", model: "m" } },
  providers: { claude: { env: { ANTHROPIC_BASE_URL: GATEWAY } } },
  settings: settings({ trustedGateways: { claude: { cli: "claude", urls: [GATEWAY] } } }),
  rows: [
    job({
      provider: "claude",
      cli: "claude",
      dueAt: "2026-10-06T02:59:00.000Z",
      resetAt: "2026-10-06T02:50:00.000Z",
      model: "m",
      identity: trustedGatewayIdentity("claude", GATEWAY, "m"),
      gatewayUrl: ROUTE,
      launch: { env: {}, authEnv: {}, route: ROUTE },
    }),
  ],
};

const TAIL = (id: string) => `tail ${id} {"direction":"tail","limit":20}`;
const WORKSPACE_BUSY =
  "[usage-auto-resume] could not read workspace w1; using the agent's own background flag Error: workspace is busy";
const SEND = (id: string) => `send ${id} {"activeTurnBehavior":"steer"}`;

test("a stop of a provider that is off is not reserved, and its account is not checked", async (t) => {
  const w = await world(t, { settings: settings({ disabledProviders: ["codex"] }) });
  await w.resumer.recover();
  w.clear();
  await w.resumer.onTurnEnded(ended("a1", "codex", failed(LIMIT)), w.host());
  assert.equal(w.trace.includes("account"), false);
  assert.deepEqual(await w.rows(), []);
});

test("a scan reads the messages only of idle agents that could have stopped, and reserves the stopped ones", async (t) => {
  const w = await world(t, {
    agents: {
      stopped: { provider: "codex", status: "error", lastError: LIMIT, workspaceId: "w1" },
      child: { provider: "claude", labels: { "paseo.parent-agent-id": "stopped" } },
      talks: { provider: "claude", workspaceId: "w1" },
      running: { provider: "claude", activeTurn: { turnId: "t" } },
      notice: { provider: "antigravity", workspaceId: null },
      hidden: { provider: "claude", background: true },
      closed: { provider: "claude", status: "closed", workspaceId: null },
    },
    timelines: { talks: says("Done."), notice: says("Individual quota reached. Resets in 2h.") },
  });
  await w.resumer.recover();
  w.clear();
  await w.resumer.scan(w.host());
  assert.deepEqual(
    w.trace
      .filter((step) => step.startsWith("tail "))
      .map((step) => step.split(" ")[1])
      .sort(),
    ["notice", "talks"],
  );
  assert.deepEqual((await w.rows()).map((row) => row.agentId).sort(), ["notice", "stopped"]);
  assert.equal(
    w.errors.filter((line) => line.includes("workspace")).length,
    1,
    "one workspace is reported once",
  );
});

test("a workspace that cannot be read is reported once for the plugin's lifetime, also over a new connection", async (t) => {
  const w = await world(t, { rows: [job({ background: undefined })] });
  await w.resumer.listScheduled(w.host("first "));
  await w.resumer.listScheduled(w.host("second "));
  assert.deepEqual(
    w.trace.filter((step) => step.includes("workspace")),
    ["first workspace w1", "second workspace w1"],
  );
  assert.deepEqual(w.errors, [WORKSPACE_BUSY]);
});

const UP_TO_SEND = (on: string) => [
  "rows",
  "settings",
  `${on}config`,
  `${on}agent a1`,
  `${on}workspace w1`,
  `${on}config`,
  `${on}${TAIL("a1")}`,
  `${on}agent a1`,
  "settings",
  `${on}workspace w1`,
  `${on}config`,
  "settings",
  "write a1",
  "resume settings",
  "settings",
  `${on}${SEND("a1")}`,
];
async function eachWay(
  t: Parameters<typeof world>[0],
  given: Given,
  check: (w: Flow, on: string, run: () => Promise<unknown>) => Promise<void>,
) {
  for (const on of ["own ", "attached "]) {
    const w = await world(t, { ...ON_GATEWAY, ...given, rows: [] });
    await w.resumer.attach(w.host("attached "));
    await w.save(ON_GATEWAY.rows);
    const row = (await w.rows())[0]!;
    w.clear();
    await check(w, on, () =>
      on === "own "
        ? w.resumer.resumeNow(w.host(on), "a1", { id: row.id, dueAt: row.dueAt })
        : w.resumer.tick(),
    );
  }
}

test("Resume now asks and sends only over the connection it came with, and a tick only over the attached one", async (t) => {
  await eachWay(t, {}, async (w, on, run) => {
    assert.deepEqual(await run(), on === "own " ? { result: "sent" } : undefined);
    assert.deepEqual(w.trace, [...UP_TO_SEND(on), "write a1", "history"], on);
    assert.equal((await w.rows())[0]!.state, "sent", on);
  });
});

test("a send that Paseo refuses goes out once and is recorded, for Resume now and the tick", async (t) => {
  await eachWay(
    t,
    {
      send: () => {
        throw new Error("busy");
      },
    },
    async (w, on, run) => {
      assert.deepEqual(await run(), on === "own " ? { result: "send_failed" } : undefined);
      assert.deepEqual(w.trace, [...UP_TO_SEND(on), "write a1", "history"], on);
      assert.deepEqual([await w.rows(), await w.results()], [[], ["send_failed"]], on);
    },
  );
});

test("a send cut by a closed connection goes out once and keeps its claim, for Resume now and the tick", async (t) => {
  const cut = new Error("Daemon client closed");
  await eachWay(
    t,
    {
      send: () => {
        throw cut;
      },
    },
    async (w, on, run) => {
      if (on === "own ") await assert.rejects(run(), (error) => error === cut);
      else await run();
      assert.deepEqual(w.trace, UP_TO_SEND(on), `${on}: nothing after the send`);
      w.now.send = () => undefined;
      await w.resumer.tick();
      assert.deepEqual(w.trace, [...UP_TO_SEND(on), "rows"], `${on}: nor by the next tick`);
      assert.deepEqual(
        [(await w.rows())[0]!.state, await w.results(), w.errors],
        ["sending", [], [WORKSPACE_BUSY]],
        `${on}: not reported as failed`,
      );
    },
  );
});

async function forAccount(
  t: Parameters<typeof world>[0],
  refuses?: (request: string) => boolean,
  given: Given = {},
) {
  const w = await world(t, { ...ON_GATEWAY, ...given, rows: [] });
  await w.resumer.attach(w.host("attached "));
  await w.save(ON_GATEWAY.rows);
  const [row] = await w.rows();
  w.clear();
  w.errors.length = 0;
  return {
    w,
    row: row!,
    run: () =>
      w.resumer.resumeNow(w.caller("own ", refuses), "a1", { id: row!.id, dueAt: row!.dueAt }),
  };
}
const asked = (w: Flow) =>
  w.trace
    .filter((step) => step.startsWith("own "))
    .map((step) => step.slice("own ".length).split(" ")[0]);

test("Resume now of an account confirms it, asks about the conversation and sends as the account, and reads the configuration as the plugin", async (t) => {
  const { w, run } = await forAccount(t);
  assert.deepEqual(await run(), { result: "sent" });
  const confirmed = w.trace.indexOf("own access");
  assert.ok(confirmed >= 0 && confirmed < w.trace.indexOf("settings"), w.trace.join("\n"));
  assert.deepEqual(new Set(asked(w)), new Set(["agent", "access", "workspace", "tail", "send"]));
  assert.ok(w.trace.includes("plugin config"));
  assert.equal((await w.rows())[0]!.state, "sent");
});

test("Resume now judges the reservation as listed while its access counts, not as listed before access was confirmed again", async (t) => {
  for (const meanwhile of ["nothing", "moved", "refused"] as const) {
    const { w, row } = await forAccount(t);
    let clock = 0,
      confirmations = 0;
    w.now.during = (step) => {
      if (step === "rows" && confirmations === 1) clock = 1_001;
    };
    const moved = { ...row, dueAt: "2026-10-06T09:00:00.000Z" };
    const caller = w.caller(
      "own ",
      () => meanwhile === "refused" && confirmations === 1 && clock > 0,
      async () => {
        confirmations += 1;
        if (confirmations === 2 && meanwhile === "moved") await w.save([moved]);
      },
      () => clock,
    );
    const run = w.resumer.resumeNow(caller, "a1", { id: row.id, dueAt: row.dueAt });
    if (meanwhile === "refused")
      await assert.rejects(run, (error) => error instanceof AccountDenied);
    else
      assert.deepEqual(
        await run,
        { result: meanwhile === "moved" ? "changed" : "sent" },
        meanwhile,
      );
    assert.equal(
      asked(w).filter((request) => request === "send").length,
      meanwhile === "nothing" ? 1 : 0,
      meanwhile,
    );
    assert.equal(
      w.trace.includes("settings"),
      meanwhile === "nothing",
      `${meanwhile}: only the reservation listed last is checked`,
    );
    if (meanwhile === "nothing") continue;
    assert.deepEqual(
      [await w.rows(), await w.results()],
      [[meanwhile === "moved" ? moved : row], []],
      meanwhile,
    );
    assert.ok(!w.said.some((line) => line.includes("resume now requested")), meanwhile);
  }
});

test("access refused at any point of a Resume now leaves the reservation pending, unsent and unrecorded", async (t) => {
  const whole = await forAccount(t);
  await whole.run();
  const requests = asked(whole.w).length;
  assert.ok(asked(whole.w).includes("send"));
  for (let allowed = 0; allowed < requests; allowed++) {
    let seen = 0,
      refused = "";
    let delivered = 0;
    const { w, row, run } = await forAccount(
      t,
      (request) => {
        if (seen++ < allowed) return false;
        refused ||= request;
        return true;
      },
      {
        send: () => {
          delivered += 1;
        },
      },
    );
    await assert.rejects(
      run(),
      (error) => error instanceof AccountDenied,
      `refused from request ${allowed}: ${refused}`,
    );
    assert.deepEqual([await w.rows(), await w.results(), delivered], [[row], [], 0], refused);
    assert.ok(
      !w.errors.some((line) => /could not continue|out of scope/.test(line)),
      w.errors.join("\n"),
    );
    await w.resumer.tick();
    assert.equal(delivered, 1, `${refused}: the next tick still continues it`);
  }
});

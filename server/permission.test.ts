import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../shared/settings";
import type { AccountRequest } from "./accounts/account-request";
import type { ResumeJob } from "./reservations/reservation-row";
import { codexRoute } from "./accounts/codex-route";
import { fingerprint } from "./session/session-launch";
import { ended, failed, NOW, world } from "./test-flows";

// What lets the plugin ask a trusted gateway for its usage, plan on it and send a continue, and what
// takes that away. Every loss meets every place that needs the permission, while the work there is
// under way, and is judged by what comes of it: what was asked and sent, and the row that is left.

const NO_RESET = "You've hit your usage limit.", LIMIT = "You've hit your usage limit. Try again in 2 hours.";
const URL = "http://codex-lb:2455/backend-api/codex", USAGE = "usage http://codex-lb:2455/v1/usage";
const RENEWS = "2026-10-06T05:00:00.000Z";
const trustedGateways = { work: { cli: "codex" as const, urls: [URL] } };
const TRUSTING: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, trustedGateways };
const CODEX = { model_provider: "lb", model_providers: { lb: { base_url: URL, env_key: "GATEWAY_KEY" } } };
const WORK = { extends: "codex", env: { GATEWAY_KEY: "fixture-key" } };
/** What the agent's session opened with, which its account checks must be made with. */
const ENV = { CODEX_HOME: "/session/codex", CODEX_ACCESS_TOKEN: "fixture-session-token" };
const usedUp = (used: number) => ({ limits: [{ limit_type: "credits", limit_window: "5h", max_value: 100, current_value: used, reset_at: RENEWS }] });

/** An agent on a trusted gateway whose usage is used up, in a session seen opening unless `opened` is false. */
async function onGateway(t: TestContext, opened = true) {
  let reads = 0;
  // Each read of the agent can be told apart by its title.
  const a1 = { provider: "work", model: "m", cwd: "/repo", get title() { return `read ${reads += 1}`; } };
  const w = await world(t, {
    agents: { a1 }, providers: { work: WORK }, settings: TRUSTING, codexConfig: CODEX, codexAnswers: true, usage: () => usedUp(100),
  });
  await w.resumer.attach(w.host());
  const open = (reason?: "refresh") => w.resumer.rememberSession(
    { agentId: "a1", provider: "work", purpose: "interactive", cwd: "/repo", env: ENV, ...(reason ? { reason } : {}) }, w.host());
  if (opened) await open();
  const stop = (message = NO_RESET) => w.resumer.onTurnEnded(ended("a1", "work", failed(message)), w.host());
  /** Forgets what was asked so far. */
  const begin = () => { w.clear(); w.asked.length = w.launched.length = reads = 0; };
  begin();
  return {
    ...w, open, stop, begin,
    /** Plans the reservation and makes it due, with usage to go on. */
    async due(): Promise<ResumeJob> {
      await stop();
      const [planned] = await w.rows();
      const row = { ...planned!, dueAt: "2026-10-06T02:59:00.000Z", resetAt: "2026-10-06T02:50:00.000Z" };
      await w.save([row]);
      w.now.usage = () => usedUp(1);
      begin();
      return row;
    },
    /** The settings as they are from now on, told as Paseo tells of a change. */
    change(settings: ProviderSettings | null) { w.now.settings = settings; w.resumer.providerSettingsChanged(settings); },
    count: (step: string) => w.trace.filter((entry) => entry.startsWith(step)).length,
  };
}
type Scene = Awaited<ReturnType<typeof onGateway>>;
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/** How Resume now answers and what is left of the reservation, once a delivery could not go on. */
const LEFT = {
  /** Exactly as it was. */
  kept: { answer: { result: "changed" }, row: "same", results: [] },
  unread: { answer: { result: "unavailable" }, row: "same", results: [] },
  /** Nothing is known of its usage: the tick looks again later. */
  unknown: { answer: { result: "unverified", waiting: "usage" }, row: "later", results: [] },
  distrusted: { answer: { result: "canceled", reason: "api_route" }, row: null, results: ["canceled/api_route"] },
  archived: { answer: { result: "changed" }, row: null, results: ["canceled/archived"] },
} as const;
/** The reset a stop is planned on: the gateway's own, none, or undefined for no reservation at all. */
const PLANNED = { usage: RENEWS, blind: null, nothing: undefined };

/** Where the permission is needed: the step of the flow, by its name and how often it came, during which it can be lost. */
const PLANNING = { "the usage check": ["account", 1], "the write": ["write a1", 1] } as const;
const DELIVERY = {
  "the usage check": ["account", 1], "the last route check": ["account", 2], "the claim": ["write a1", 1],
  "the prompt": ["resume settings", 1], "the last settings read": ["settings", 4],
} as const;

/** A thing that takes the permission away, and what it leaves at each place. */
interface Loss {
  happens(w: Scene): unknown;
  planning: { [P in keyof typeof PLANNING]: keyof typeof PLANNED };
  delivery: { [P in keyof typeof DELIVERY]: keyof typeof LEFT };
}
/** The same at every place, but for the ones named. */
const planning = (left: keyof typeof PLANNED, but: Partial<Loss["planning"]> = {}): Loss["planning"] => ({ "the usage check": left, "the write": left, ...but });
const delivery = (left: keyof typeof LEFT, but: Partial<Loss["delivery"]> = {}): Loss["delivery"] => ({
  "the usage check": left, "the last route check": left, "the claim": left, "the prompt": left, "the last settings read": left, ...but,
});
const LOSSES = {
  "trust is removed": { happens: (w) => w.change(DEFAULT_PROVIDER_SETTINGS), planning: planning("nothing"), delivery: delivery("distrusted") },
  "trust is removed and given again": {
    happens: (w) => { w.change(DEFAULT_PROVIDER_SETTINGS); w.change(TRUSTING); }, planning: planning("blind"), delivery: delivery("kept"),
  },
  "the settings cannot be read": { happens: (w) => w.change(null), planning: planning("blind"), delivery: delivery("kept", { "the last route check": "unread" }) },
  "the settings could not be read for a while": { happens: (w) => { w.change(null); w.change(TRUSTING); }, planning: planning("blind"), delivery: delivery("kept") },
  "the session closes": { happens: (w) => w.resumer.sessionClosed("a1"), planning: planning("nothing"), delivery: delivery("kept") },
  "another session opens": { happens: (w) => void w.open(), planning: planning("nothing"), delivery: delivery("kept") },
  "the session is refreshed": { happens: (w) => void w.open("refresh"), planning: planning("nothing"), delivery: delivery("kept") },
  // The claim is not archived, so what it gives back is left for the next check of the agent.
  "the agent is archived": { happens: (w) => void w.resumer.forget("a1"), planning: planning("nothing"), delivery: delivery("archived", { "the prompt": "kept", "the last settings read": "kept" }) },
  // Another stop finds the provider on another CLI, so which route the session runs on is unknown. What was read before stays.
  "the route comes into doubt": {
    async happens(w) {
      w.now.providers = { work: { extends: "acp" } };
      await w.stop();
      w.now.providers = { work: WORK };
    },
    planning: planning("blind", { "the write": "usage" }), delivery: delivery("kept", { "the usage check": "unknown" }),
  },
} satisfies Record<string, Loss>;
const losses = Object.entries<Loss>(LOSSES);

/** Runs `happens` during the step's nth coming, and says whether that came. */
function during(w: Scene, [step, nth]: readonly [string, number], happens: () => unknown): () => boolean {
  let left = nth;
  w.now.during = (at) => (at === step && (left -= 1) === 0 ? happens() : undefined);
  return () => left <= 0;
}

test("a stop is planned on a gateway's usage only while its trust and its session hold", async (t) => {
  for (const [place, step] of Object.entries(PLANNING) as Array<[keyof typeof PLANNING, readonly [string, number]]>) {
    for (const [name, loss] of [["nothing happens", null], ...losses] as Array<[string, Loss | null]>) {
      const w = await onGateway(t);
      const label = `${name} during ${place}`;
      const reached = during(w, step, () => loss?.happens(w));
      await w.stop();
      assert.ok(reached(), label);
      assert.equal(w.count(USAGE), loss && place === "the usage check" ? 0 : 1, label);
      assert.equal((await w.rows())[0]?.resetAt, PLANNED[loss ? loss.planning[place] : "usage"], label);
    }
  }
});

test("a gateway's usage is asked, and a continue sent, only while its trust and its session hold", async (t) => {
  for (const mode of ["the tick", "Resume now"] as const) {
    for (const [place, step] of Object.entries(DELIVERY) as Array<[keyof typeof DELIVERY, readonly [string, number]]>) {
      for (const [name, loss] of [["nothing happens", null], ...losses] as Array<[string, Loss | null]>) {
        const w = await onGateway(t);
        const row = await w.due();
        const label = `${mode}: ${name} during ${place}`;
        const reached = during(w, step, () => loss?.happens(w));
        const answer = mode === "the tick" ? await w.resumer.tick() : await w.resumer.resumeNow(w.host(), "a1", { id: row.id, dueAt: row.dueAt });
        assert.ok(reached(), label);
        assert.equal(w.count(USAGE), loss && place === "the usage check" ? 0 : 1, label);
        assert.equal(w.count("send "), loss ? 0 : 1, label);
        // Nothing past the claim is read once the claim was refused.
        assert.equal(w.count("resume settings"), !loss || place === "the prompt" || place === "the last settings read" ? 1 : 0, label);
        const [after = null] = await w.rows();
        if (!loss) {
          assert.deepEqual([after?.state, await w.results()], ["sent", ["continued"]], label);
          continue;
        }
        const left = LEFT[loss.delivery[place]];
        if (mode === "Resume now") assert.deepEqual(answer, left.answer, label);
        assert.deepEqual(await w.results(), left.results, label);
        if (left.row === null) assert.equal(after, null, label);
        else if (left.row === "same" || mode === "Resume now") assert.deepEqual(plain(after), plain(row), label);
        else assert.deepEqual([after?.state, after?.waiting, after!.dueAt > NOW.toISOString()], ["pending", "usage", true], label);
      }
    }
  }
});

test("another route found by the last route check cancels, unless trust changed under that check", async (t) => {
  const elsewhere = { model_provider: "lb", model_providers: { lb: { base_url: "https://api.example", env_key: "GATEWAY_KEY" } } };
  for (const [name, left] of [["nothing", "distrusted"], ["trust is removed and given again", "kept"], ["the settings could not be read for a while", "kept"]] as const) {
    const w = await onGateway(t);
    const row = await w.due();
    during(w, DELIVERY["the last route check"], () => { w.now.codexConfig = elsewhere; if (name !== "nothing") LOSSES[name].happens(w); });
    assert.deepEqual(await w.resumer.resumeNow(w.host(), "a1", { id: row.id, dueAt: row.dueAt }), LEFT[left].answer, name);
    assert.deepEqual([w.count("send "), plain((await w.rows())[0] ?? null), await w.results()], [0, LEFT[left].row && plain(row), LEFT[left].results], name);
  }
});

test("nothing runs between the last permission and the send: what takes it away first stops the continue", async (t) => {
  for (const name of ["the session closes", "trust is removed"] as const) {
    const outcomes = new Set<string>();
    // The loss is queued ever later after the last settings were asked for, one promise turn at a time.
    for (let turns = 0; turns < 40; turns += 1) {
      const w = await onGateway(t);
      const row = await w.due();
      during(w, DELIVERY["the last settings read"], () => {
        let later = Promise.resolve();
        for (let turn = 0; turn < turns; turn += 1) later = later.then(() => {});
        void later.then(() => { w.trace.push("lost"); LOSSES[name].happens(w); });
      });
      const { result } = await w.resumer.resumeNow(w.host(), "a1", { id: row.id, dueAt: row.dueAt });
      const label = `${name}, ${turns}: ${w.trace.join(", ")}`;
      const sent = w.trace.findIndex((step) => step.startsWith("send ")), lost = w.trace.indexOf("lost");
      assert.equal(result === "sent", sent !== -1, label);
      assert.ok(sent === -1 || lost === -1 || sent < lost, label);
      outcomes.add(sent === -1 ? "held" : "sent");
    }
    assert.deepEqual([...outcomes].sort(), ["held", "sent"], `${name}: it came both before and after the send`);
  }
});

const LAUNCH = {
  env: { CODEX_HOME: ENV.CODEX_HOME }, authEnv: { CODEX_ACCESS_TOKEN: true },
  fingerprints: { CODEX_ACCESS_TOKEN: fingerprint("CODEX_ACCESS_TOKEN", ENV.CODEX_ACCESS_TOKEN) }, route: codexRoute(CODEX).opening, cli: "codex",
};
const TOKENS = { CODEX_ACCESS_TOKEN: ENV.CODEX_ACCESS_TOKEN };

test("an account is asked for as its agent, its session and the settings are, and a gateway proved and its usage asked as the check needs", async (t) => {
  const common = { source: "codex", at: NOW.toISOString(), session: { launch: LAUNCH, tokens: TOKENS }, trustedGateways };
  const planned = (read: number, mode: AccountRequest["mode"], observed = true) => ({ ...common, title: `read ${read}`, mode, gatewayContext: { for: "planning", observed } });
  const identity = (w: Scene) => w.rows().then(([row]) => row!.identity);
  const cases: Array<[name: string, opened: boolean, proved: boolean, usage: number, run: (w: Scene, paseo: ReturnType<Scene["host"]>) => Promise<unknown[]>]> = [
    ["a stop that states no reset", true, true, 1, async (w, paseo) => { await w.resumer.onTurnEnded(ended("a1", "work", failed(NO_RESET)), paseo); return [planned(2, "usage")]; }],
    ["a stop that states one", true, true, 0, async (w, paseo) => { await w.resumer.onTurnEnded(ended("a1", "work", failed(LIMIT)), paseo); return [planned(2, "identity")]; }],
    ["a stop in a session not seen opening", false, false, 0, async (w, paseo) => {
      await w.resumer.onTurnEnded(ended("a1", "work", failed(NO_RESET)), paseo);
      return [{ ...planned(2, "usage", false), session: {} }];
    }],
    ["a stop a scan finds", true, false, 0, async (w, paseo) => {
      Object.assign(w.now.agents, { a1: { provider: "work", model: "m", cwd: "/repo", title: "read 2", status: "error", lastError: LIMIT } });
      await w.resumer.scan(paseo);
      return [planned(2, "identity", false)];
    }],
    ["Resume now", true, true, 1, async (w, paseo) => {
      const row = await w.due(), bound = await identity(w);
      // Other settings since the first check, which the last one goes by.
      const later = { work: { cli: "codex" as const, urls: [URL, "https://other.example"] } };
      during(w, [USAGE, 1], () => { w.now.settings = { ...TRUSTING, trustedGateways: later }; });
      await w.resumer.resumeNow(paseo, "a1", { id: row.id, dueAt: row.dueAt });
      return [{ ...common, title: "read 1", gatewayContext: { for: "delivery", identity: bound } }, { ...common, title: "read 2", mode: "identity", trustedGateways: later }];
    }],
  ];
  for (const [name, opened, proved, usage, run] of cases) {
    const w = await onGateway(t, opened);
    const paseo = w.host();
    const expected = await run(w, paseo);
    assert.deepEqual(plain(w.asked.map(({ agent, paseo: _paseo, ...request }) => ({ ...request, title: agent.title }))), expected, name);
    assert.ok(w.asked.every((request) => request.paseo === paseo), name);
    assert.deepEqual([!!(await identity(w)), w.count(USAGE)], [proved, usage], name);
    // What the checks made of it: the agent's own folder, and the session's own login over the provider's variables.
    assert.deepEqual(w.launched.map(({ cwd, env }) => [cwd, env.CODEX_HOME, env.CODEX_ACCESS_TOKEN, env.GATEWAY_KEY]),
      expected.map(() => ["/repo", ...(opened ? [ENV.CODEX_HOME, ENV.CODEX_ACCESS_TOKEN] : [process.env.CODEX_HOME, process.env.CODEX_ACCESS_TOKEN]), "fixture-key"]), name);
  }
});

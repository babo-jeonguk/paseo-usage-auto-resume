import assert from "node:assert/strict";
import { accountInstances } from "../../e2e/support/account-instances.mjs";
import { limitWith } from "../../e2e/support/providers.mjs";
import { compareStableVersions } from "./paseo-versions.mjs";

const noted = ({ note, evidence }) => ({
  evidence,
  note: note ? "limit-replayed-and-reserved-again" : undefined,
});

const checks = {
  async installed({ session: s, provider, source, sha }) {
    await s.paseo("plugin", "install", source, "--ref", sha, "--json");
    assert.match(await s.paseo("plugin", "ls", "usage-auto-resume"), /usage-auto-resume\s+running/);
    assert.equal(await s.pluginRevision(), sha, "installed commit");
    assert.deepEqual(await s.rpc("auto-resume.list"), { jobs: [] });
    await s.discovered([provider], `${provider} discovered`, 90000);
    assert.deepEqual((await s.pluginErrors()).bad, []);
    return "the unchanged checkout runs, answers its RPCs and finds the provider";
  },
  "account-instances": ({ session, seats, root }) => accountInstances(session, seats, root),
  // Two reservations, so that each later check can show that the other one was left alone.
  async "limit-reserved"({ session: s, scenario, provider, state }) {
    await s.patchInstalled();
    const limited = async (title) => {
      const agent = await s.mkAgent(title, provider);
      const { job, evidence } =
        provider === "opencode"
          ? await scenario.limitWithoutReset(agent)
          : await scenario.limitReserved(provider, agent);
      return { agent, job, evidence };
    };
    state.tick = await limited("Automatic tick");
    state.manual = await limited("Resume now");
    return state.tick.evidence;
  },
  async upgraded({ host, scenario, state, upgradeCli }) {
    return scenario.upgrade(host, [{ manual: state.manual, tick: state.tick }], upgradeCli);
  },
  async "tick-continues-once"({ session: s, scenario, provider, state }) {
    const result = noted(await scenario.tick(provider, state.tick.agent, state.tick.job));
    const { id, dueAt } = state.manual.job,
      waiting = await s.jobOf(state.manual.agent.id);
    assert.deepEqual(
      { id: waiting?.id, dueAt: waiting?.dueAt, state: waiting?.state },
      { id, dueAt, state: "pending" },
      "a reservation that was not due changed",
    );
    return result;
  },
  async "resume-now"({ scenario, provider, state }) {
    return noted(await scenario.resumeNow(provider, state.manual.agent, state.manual.job));
  },
  "provider-off": ({ scenario, provider }) =>
    scenario.providerOff(provider, provider, "Provider off"),
  "missed-while-off": ({ scenario, provider }) =>
    scenario.startupScan(provider, provider, "Missed while disabled"),
  "closed-by-restart": ({ scenario, provider }) =>
    scenario.closedAgent(provider, provider, "Closed by a restart"),
  async "manual-waits"({ scenario, provider }) {
    return noted(await scenario.manualWaits(provider, provider, "Manual"));
  },
  async background({ session: s, scenario, provider }) {
    await s.setResumeBackground(true);
    const agent = await s.mkAgent("Background", provider, { background: true });
    const job = await s.hit(agent, provider, limitWith(provider, 7200));
    assert.equal(job.background, true);
    return noted(await scenario.tick(provider, agent, job));
  },
  "shared-access": ({ host, scenario, provider }) =>
    scenario.sharedAccess(host, provider, "Shared host"),
  async "log-clean"({ session: s }) {
    const { lines, bad } = await s.pluginErrors();
    assert.deepEqual(bad, []);
    return `${lines.length} plugin lines, none an error`;
  },
};

const SMOKE = ["installed", "limit-reserved", "tick-continues-once", "resume-now"];
const SUITES = {
  smoke: SMOKE,
  full: [...SMOKE, "provider-off", "manual-waits", "missed-while-off", "closed-by-restart"],
  upgrade: ["installed", "limit-reserved", "upgraded", "tick-continues-once", "resume-now"],
};
export const suiteNames = Object.keys(SUITES);

export const runsAccountInstances = ({ suite, provider, paseo }) =>
  suite !== "upgrade" &&
  provider === "codex" &&
  typeof paseo === "string" &&
  compareStableVersions(paseo, "0.23.0") >= 0;

export function suiteChecks(lane) {
  const { suite, provider, paseo } = lane;
  const claude = provider === "claude";
  // Paseo 0.23 is the first with accounts, and what they may do does not depend on the provider.
  const shared = claude && suite !== "upgrade" && compareStableVersions(paseo, "0.23.0") >= 0;
  const steps = [...SUITES[suite]];
  if (runsAccountInstances(lane))
    steps.splice(steps.indexOf("installed") + 1, 0, "account-instances");
  return [
    ...steps,
    ...(claude && suite === "full" ? ["background"] : []),
    ...(shared ? ["shared-access"] : []),
    "log-clean",
  ].map((id) => ({ id, run: checks[id] }));
}
// `released` is judged after the run gave up its processes and ports.
export const expectedChecks = (lane) => [...suiteChecks(lane).map(({ id }) => id), "released"];

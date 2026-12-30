import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runResources } from "./run-resources.mjs";
import { paseoHost, startLocalServices, writeDaemonHome } from "./support/daemon.mjs";
import { API, limitWith, providerConfig } from "./support/providers.mjs";
import { makeSandbox, pathEntries } from "./support/sandbox.mjs";
import { scenarios } from "./support/scenarios.mjs";
import { PLUGIN, pluginSession } from "./support/session.mjs";
import { refuseShallowSource } from "./support/source.mjs";
import { iso, sleep, waitFor } from "./support/waits.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), []),
);
const label = args.label ?? "run";
const suites = (args.suites ?? "claude").split(",");
const MIN = args.min === "1";
const UI = args.ui === "1";
const ONLY = (args.only ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const wants = (id) => ONLY.length === 0 || ONLY.includes(String(id));
const GIT_SOURCE = args.source ?? "git:babo-jeonguk/paseo-usage-auto-resume";
const OLD_REF = args.from ?? "v1.2.2",
  NEW_REF = args.to ?? "main";
let oldRevision = "";
// Must be part of `DEFAULT_CONTINUE_PROMPT` in shared/prompt.ts: with another text the run would not recognize a
// continue sent with the built-in prompt. The check only looks for the text somewhere in that file.
const DEFAULT_MARK = "Continue the unfinished work from where it stopped.";
if (!readFileSync(join(here, "..", "shared", "prompt.ts"), "utf8").includes(DEFAULT_MARK)) {
  throw new Error("e2e DEFAULT_MARK drifted from shared/prompt.ts");
}
const RECOVERY_MARK = "UAR-RECOVERY-MARK go on.";

refuseShallowSource(GIT_SOURCE);
const sandbox = await makeSandbox(args.root, pathEntries(args.path));
const {
  root,
  home,
  env: baseEnv,
  files: { daemonLog, modelLog, proxyLog },
} = sandbox;
const out = args.out ?? join(here, "out-" + label);
await mkdir(out, { recursive: true });
const host = await paseoHost({ cliDir: args.cli, sandbox, webUi: UI, clientId: "uar-e2e" });
const { paseo, run } = host;

const results = [];
const loopDelay = monitorEventLoopDelay({ resolution: 100 });
loopDelay.enable();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const step = async (item, suite, name, fn) => {
  try {
    const ev = await fn();
    results.push({ item, suite, ok: true, name, ev: String(ev ?? "") });
    log(`OK   [${item}/${suite}] ${name} :: ${ev ?? ""}`);
    return true;
  } catch (e) {
    results.push({ item, suite, ok: false, name, ev: String(e?.message ?? e).slice(0, 700) });
    log(`FAIL [${item}/${suite}] ${name} :: ${String(e?.message ?? e).slice(0, 400)}`);
    return false;
  }
};
const note = (item, suite, name, ev) => {
  results.push({ item, suite, ok: null, name, ev });
  log(`NOTE [${item}/${suite}] ${name} :: ${ev}`);
};

const resources = runResources(host);
const session = pluginSession({
  resources,
  paseo,
  sandbox,
  defaultMark: DEFAULT_MARK,
  openCodeModel: args.model,
});
const {
  rpc,
  jobsFile,
  historyFile,
  readJobs,
  readHistory,
  writeJobs,
  jobOf,
  editJob,
  setUsage,
  setModel,
  allRequests,
  writeSettings,
  setResumeBackground,
  newContinues,
  pluginDir,
  pluginRevision,
  patchInstalled,
  discovered,
  pluginLogLines,
  pluginErrors,
  mkAgent,
  timelineText,
  readAgent,
  agentStatus,
  agentCount,
  probeFor,
  hit,
} = session;
const scenario = scenarios(session);
// A release that predates a provider cannot discover it, so item 1 expects only the suites that release supports; item
// 2 checks the version under test.
const installedSources = async () => {
  const source = await readFile(join(await pluginDir(), "shared", "settings.ts"), "utf8").catch(
    () => "",
  );
  const list = /USAGE_SOURCES[^=]*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? "";
  return [...list.matchAll(/"([a-z]+)"/g)].map((match) => match[1]);
};
const noted = (item, suite, { note: text, evidence }) => {
  if (text) note(item, suite, "row after the continue", text);
  return evidence;
};

const checkProviderOff = (S, provider, title) =>
  step(9, S, "turning the provider off cancels its pending reservations (settings file edit)", () =>
    scenario.providerOff(S, provider, title),
  );
const checkStartupScan = (S, provider, title) =>
  step(
    11,
    S,
    "startup scan: agent stopped at a limit while the plugin was disabled gets a reservation after enabling",
    () => scenario.startupScan(S, provider, title),
  );
const checkClosedAgent = (S, provider, title) =>
  step(
    16,
    S,
    "a reservation whose agent a daemon restart closed is continued at its due time, and by Resume now",
    () => scenario.closedAgent(S, provider, title),
  );

const writeDaemonConfig = async (patch) => {
  const file = join(home, "config.json");
  const current = JSON.parse(await readFile(file, "utf8"));
  current.agents = { ...(current.agents ?? {}), ...patch };
  await writeFile(file, JSON.stringify(current, null, 2));
};
const recoveryPrompts = (provider) =>
  allRequests().filter((r) => r.api === API[provider] && r.last.includes(RECOVERY_MARK)).length;

const stopAtLimit = async (agent, suite, state) => {
  await setModel(API[suite], state);
  await resources.client.sendAgentMessage(agent.id, "Work on the task.");
  await waitFor(
    async () =>
      (await agentStatus(agent.id)) !== "running" &&
      (await timelineText(agent.id)).some((l) => /limit|quota|free usage|429/i.test(l)),
    "agent stopped at the limit",
    240000,
    1000,
  );
  await setModel(API[suite], { mode: "text" });
  await sleep(4000);
};

await resources.use(async () => {
  try {
    const { modelUrl, proxyUrl } = await startLocalServices(resources, sandbox.files);
    const providers = await providerConfig({
      root,
      suites,
      binaries: {
        claude: args.claude,
        codex: args.codex,
        antigravity: args.agy,
        opencode: args.opencode,
      },
      modelUrl,
      proxyUrl,
      openCodeModel: args.model,
      claudeExtra: args.overload ? { CLAUDE_CODE_MAX_RETRIES: "0" } : {},
    });
    if (UI && providers.claude)
      providers["claude-manual"] = {
        extends: "claude",
        label: "Claude Manual",
        env: { ANTHROPIC_BASE_URL: "" },
      };
    await writeDaemonHome(home, { providers, webUi: UI, recoveryMark: RECOVERY_MARK });
    await resources.start();
    log(
      `daemon up (Paseo ${host.version}) at ${host.target}; suites=${suites}; ui=${UI}; min=${MIN}`,
    );
    await session.openWorkspace("UAR E2E");

    if (args.overload) {
      const source = join(root, "source");
      await cp(dirname(here), source, {
        recursive: true,
        filter: (p) =>
          !["node_modules", ".git", ".scratch", ".cache"].includes(p.split(/[\\/]/).at(-1)),
      });
      await resources.client.installPluginSource({ source });
      await patchInstalled();
      const { runOverload } = await import("./overload.mjs");
      await runOverload({
        suites,
        step,
        client: () => resources.client,
        rpc,
        mkAgent,
        setModel,
        jobOf,
        readHistory,
        waitFor,
        sleep,
        API,
        out,
        paseoVersion: host.version,
        daemonLog,
        binaries: { claude: args.claude, codex: args.codex, antigravity: args.agy },
        run,
        baseEnv,
      });
    } else {
      await step(
        1,
        "claude",
        `install ${OLD_REF} through paseo plugin install (git source + ref)`,
        async () => {
          await paseo("plugin", "install", GIT_SOURCE, "--ref", OLD_REF, "--json");
          const ls = await paseo("plugin", "ls", PLUGIN);
          assert.match(ls, /usage-auto-resume\s+running/, ls);
          const rev = await pluginRevision();
          assert.ok(rev, "no revision reported");
          oldRevision = rev;
          assert.deepEqual(await rpc("auto-resume.list"), { jobs: [] });
          // Provider discovery settles a few seconds after the daemon starts.
          const supported = await installedSources();
          assert.ok(supported.length, "could not read the installed provider list");
          const expected = suites.filter((s) => supported.includes(s));
          const provs = await discovered(
            expected,
            `providers ${expected.join(",")} discovered`,
            90000,
          );
          const plog = await paseo("plugin", "logs", PLUGIN);
          assert.doesNotMatch(plog, /error|failed/i, plog.slice(0, 300));
          return `status running, revision ${rev}, ${OLD_REF} supports ${supported.join(",")}, providers ${provs.join(",")}, plugin logs clean`;
        },
      );
      await patchInstalled();

      let legacyJob = null,
        legacyAgent = null;
      if (suites.includes("claude")) {
        legacyAgent = await mkAgent("Legacy reservation");
        const mark = (await pluginLogLines()).length;
        await setModel("claude", { mode: "limit", resetInSec: 5 * 3600 });
        await resources.client.sendAgentMessage(legacyAgent.id, "Work on the task.");
        legacyJob = await waitFor(
          async () => {
            const j = await jobOf(legacyAgent.id);
            return j?.state === "pending" ? j : null;
          },
          `${OLD_REF} reservation`,
          90000,
          1000,
        ).catch(() => null);
        await setModel("claude", { mode: "text" });
        await sleep(3000);
        const probe = await probeFor(legacyAgent.id);
        note(
          2,
          "claude",
          `${OLD_REF} baseline on Paseo ${host.version}`,
          `real CLI limit hit -> reservation by ${OLD_REF}: ${legacyJob ? "YES (due " + legacyJob.dueAt + ")" : "NO"}; turn_end probe: ${probe.join(" | ") || "none"}; agent status ${await agentStatus(legacyAgent.id)}`,
        );
      }

      let seeded = false;
      if (suites.includes("claude")) {
        await step(
          2,
          "claude",
          `reservation + history on ${OLD_REF} survive the update to ${NEW_REF}`,
          async () => {
            if (!legacyJob) {
              // v1.2.2 on Paseo 0.13 does not detect a normal turn end that carries only the notice: seed one.
              const agent = await mkAgent("Seeded legacy reservation");
              seeded = true;
              legacyAgent = agent;
              await writeJobs([
                {
                  agentId: agent.id,
                  provider: "claude",
                  resetAt: null,
                  dueAt: iso(Date.now() + 5 * 3600000),
                  baseline: null,
                  attempts: 0,
                  state: "pending",
                  enabled: true,
                  retries: 0,
                },
              ]);
              await waitFor(
                async () =>
                  (await rpc("auto-resume.list")).jobs.some((j) => j.agentId === agent.id),
                `seeded job listed by ${OLD_REF}`,
                60000,
              );
            }
            const ago = (m) => iso(Date.now() - m * 60000);
            const h = await readHistory();
            await writeFile(
              historyFile,
              JSON.stringify(
                {
                  version: 1,
                  entries: [
                    ...h,
                    {
                      id: "e2e-h1",
                      at: ago(90),
                      agentId: legacyAgent.id,
                      provider: "claude",
                      outcome: "canceled",
                      reason: "new_message",
                      title: "Old canceled",
                    },
                    {
                      id: "e2e-h2",
                      at: ago(30),
                      agentId: "gone-agent",
                      provider: "claude",
                      outcome: "continued",
                      title: "Old finished task",
                    },
                  ],
                },
                null,
                2,
              ),
            );
            const jobBefore = await jobOf(legacyAgent.id),
              histBefore = await readFile(historyFile, "utf8");
            const listBefore = (await rpc("auto-resume.list")).jobs.find(
              (j) => j.agentId === legacyAgent.id,
            );
            assert.ok(listBefore, `${OLD_REF} lists the reservation`);
            const upd = await paseo("plugin", "update", PLUGIN, "--ref", NEW_REF, "--yes");
            assert.match(upd, /updated/, upd);
            const rev = await pluginRevision();
            assert.ok(rev && rev !== oldRevision, "revision " + rev);
            await patchInstalled();
            const updatedProviders = await discovered(
              suites,
              `providers ${suites.join(",")} after the update`,
              120000,
            );
            const jobAfter = await jobOf(legacyAgent.id);
            assert.deepEqual(jobAfter, jobBefore, "job changed by the update");
            assert.ok(
              (await rpc("auto-resume.list")).jobs.some((j) => j.agentId === legacyAgent.id),
              "PR lists the reservation",
            );
            const histAfter = await readFile(historyFile, "utf8");
            assert.equal(histAfter, histBefore, "history.json changed by the update");
            assert.ok(
              (await rpc("auto-resume.history")).entries.length >=
                JSON.parse(histBefore).entries.length,
              "PR history RPC reads the earlier entries",
            );
            return `created on ${OLD_REF} ${seeded ? `(seeded jobs.json: ${OLD_REF} made no reservation on this Paseo)` : "(by the real hook)"}; updated to ${rev.slice(0, 7)} via plugin update --ref; providers ${updatedProviders.join(",")}; job + history.json byte-identical, listed by the new version, its history RPC reads the ${JSON.parse(histBefore).entries.length} earlier entries (v1.2.2 itself has no history/resume-now/note RPCs)`;
          },
        );
      } else {
        await step(
          2,
          "plugin",
          `update to ${NEW_REF} and discover every requested provider`,
          async () => {
            const upd = await paseo("plugin", "update", PLUGIN, "--ref", NEW_REF, "--yes");
            assert.match(upd, /updated/, upd);
            await patchInstalled();
            const ids = await discovered(
              suites,
              `providers ${suites.join(",")} after the update`,
              120000,
            );
            return `updated to ${NEW_REF}; providers ${ids.join(",")}`;
          },
        );
      }
      if (legacyAgent) {
        await resources.client.archiveAgent(legacyAgent.id).catch(() => {});
        await sleep(1500);
      }

      if (suites.includes("claude")) {
        const S = "claude";
        const a = await mkAgent("Limit detect");
        let jobA;
        await step(3, S, "real CLI limit -> reservation at stated reset + 2 min", async () => {
          const t0 = Date.now();
          jobA = await hit(a, S, { mode: "limit", resetInSec: 5400 });
          const lim = allRequests()
            .filter((r) => r.api === "claude" && r.mode === "limit")
            .at(-1);
          const expectedReset = Date.parse(lim.t) + 5400 * 1000;
          const text = (await timelineText(a.id))
            .filter((l) => /hit your|limit/i.test(l))
            .join(" | ");
          assert.ok(
            Math.abs(Date.parse(jobA.resetAt) - expectedReset) < 90000,
            `resetAt ${jobA.resetAt} vs expected ~${iso(expectedReset)}`,
          );
          assert.equal(
            Date.parse(jobA.dueAt) - Date.parse(jobA.resetAt),
            120000,
            "due = reset + 2m",
          );
          const probes = await probeFor(a.id);
          return `notice [${text.slice(0, 120)}]; resetAt ${jobA.resetAt}, dueAt ${jobA.dueAt} (+2m); reservation after ${Math.round(jobA._latencyMs / 1000)}s; hook probe: ${probes.join(" | ")}; agent status ${await agentStatus(a.id)}; mode=real CLI 429 + unified rate-limit headers -> CLI-synthesized notice`;
        });
        if (jobA) {
          await step(
            3,
            S,
            "turn_ended carried an empty timeline on 0.13 (only the new read finds the notice)",
            async () => {
              const probes = await probeFor(a.id);
              assert.ok(probes.length, "no probe line");
              const tl = probes.map((p) => (p.match(/timeline\.length=(\S+)/) ?? [])[1]);
              if (host.version.startsWith("0.13"))
                assert.ok(
                  tl.every((x) => x === "0"),
                  "timeline.length " + tl,
                );
              return `event timeline.length=${tl.join(",")} on Paseo ${host.version}; ${probes.join(" | ")}`;
            },
          );
          if (args.hold) {
            await writeFile(
              join(root, "hold.json"),
              JSON.stringify({
                origin: `http://${host.target}`,
                agentId: a.id,
                title: a.title,
                job: jobA,
                workspace: session.workspace.id,
              }),
            );
            log("HOLD: daemon kept; touch " + join(root, "release") + " to continue");
            await waitFor(() => existsSync(join(root, "release")), "release", 3 * 3600000, 2000);
          }
          await step(
            4,
            S,
            "+10m / +30m / +1h / Change time move the reservation own due time (reschedule RPC)",
            async () => {
              let cur = jobA.dueAt;
              const seen = [];
              for (const [name, ms] of [
                ["+10m", 600000],
                ["+30m", 1800000],
                ["+1h", 3600000],
              ]) {
                const want = iso(Date.parse(cur) + ms);
                const r = await rpc("auto-resume.reschedule", {
                  agentId: a.id,
                  id: jobA.id,
                  dueAt: cur,
                  newDueAt: want,
                });
                assert.deepEqual(r, { changed: true, dueAt: want }, name + " " + JSON.stringify(r));
                assert.equal((await jobOf(a.id)).dueAt, want);
                cur = want;
                seen.push(`${name}->${want.slice(11, 16)}`);
              }
              const custom = iso(Date.parse(jobA.dueAt) + 3 * 3600000 + 7 * 60000);
              const r2 = await rpc("auto-resume.reschedule", {
                agentId: a.id,
                id: jobA.id,
                dueAt: cur,
                newDueAt: custom,
              });
              assert.deepEqual(r2, { changed: true, dueAt: custom });
              const early = await rpc("auto-resume.reschedule", {
                agentId: a.id,
                id: jobA.id,
                dueAt: custom,
                newDueAt: iso(Date.now() + 120000),
              });
              assert.equal(
                (await jobOf(a.id)).dueAt,
                custom,
                "earlier than reset+2m must be refused: " + JSON.stringify(early),
              );
              const j = await jobOf(a.id);
              assert.equal(j.enabled, true);
              return `${seen.join(", ")}, Change time -> ${custom}; below reset+2m refused (${JSON.stringify(early)})`;
            },
          );
        }
        const b = await mkAgent("Note and custom prompt");
        await step(
          5,
          S,
          "extra instructions + custom continue prompt are sent together; note deleted after sending",
          async () => {
            const jobB = await hit(b, S);
            const NOTE = "E2E-NOTE-" + Math.random().toString(36).slice(2, 8),
              CUSTOM =
                "E2E-CUSTOM-PROMPT-" + Math.random().toString(36).slice(2, 8) + " please carry on.";
            assert.deepEqual(
              await rpc("auto-resume.set-note", { agentId: b.id, id: jobB.id, note: NOTE }),
              { changed: true },
            );
            assert.equal((await jobOf(b.id)).note, NOTE);
            await writeSettings("resume", 1, { continuePrompt: CUSTOM });
            await sleep(1500);
            const fresh = newContinues(S, CUSTOM);
            await editJob(b.id, {
              resetAt: iso(Date.now() - 120000),
              dueAt: iso(Date.now() - 60000),
            });
            const req = await fresh.one();
            assert.ok(req.last.includes(NOTE), "note missing in sent text");
            assert.ok(
              req.last.includes("Additional instructions from the user for this continue:"),
              "heading missing",
            );
            const after = await jobOf(b.id);
            assert.ok(!after || !after.note, "note kept after sending: " + JSON.stringify(after));
            assert.ok(
              !(await readFile(jobsFile, "utf8")).includes(NOTE),
              "note still in jobs.json",
            );
            await waitFor(
              async () => !(await jobOf(b.id)),
              "row cleared after next turn",
              180000,
              1000,
            );
            await writeSettings("resume", 1, { continuePrompt: null });
            return `one continue with custom prompt + heading + note (${NOTE}); note absent from jobs.json after send; ${(
              await readHistory()
            )
              .filter((h) => h.agentId === b.id)
              .map((h) => h.outcome)
              .join(",")}`;
          },
        );
        const c = await mkAgent("Resume now");
        await step(
          6,
          S,
          "Resume now: used_up / unverified leave the reservation and send nothing; ready sends exactly one (manual)",
          async () => {
            const jobC = await hit(c, S);
            const before = await jobOf(c.id),
              fresh = newContinues(S);
            const until = iso(Date.now() + 40 * 60000);
            await setUsage({ usage: "limited", until });
            const r1 = await rpc("auto-resume.resume-now", {
              agentId: c.id,
              id: jobC.id,
              dueAt: jobC.dueAt,
            });
            assert.deepEqual(r1, { result: "used_up", until });
            await setUsage({ usage: "auth" });
            const r2 = await rpc("auto-resume.resume-now", {
              agentId: c.id,
              id: jobC.id,
              dueAt: jobC.dueAt,
            });
            assert.equal(r2.result, "unverified", JSON.stringify(r2));
            assert.deepEqual(
              await jobOf(c.id),
              before,
              "reservation changed by blocked Resume now",
            );
            await sleep(2500);
            fresh.none();
            await setUsage({});
            const r3 = await rpc("auto-resume.resume-now", {
              agentId: c.id,
              id: jobC.id,
              dueAt: jobC.dueAt,
            });
            assert.deepEqual(r3, { result: "sent" });
            await fresh.one();
            await waitFor(async () => !(await jobOf(c.id)), "row cleared", 180000, 1000);
            const h = (await readHistory()).find(
              (e) => e.agentId === c.id && e.outcome === "continued",
            );
            assert.equal(h?.trigger, "manual");
            return `used_up ${JSON.stringify(r1)}; unverified ${JSON.stringify(r2)}; job unchanged, 0 sent; ready -> ${JSON.stringify(r3)}, exactly 1 continue, history trigger=manual`;
          },
        );
        const d = await mkAgent("Automatic tick");
        await step(
          7,
          S,
          "tick sends exactly one continue to the same agent, no new agent, row clears after next turn",
          async () => {
            await hit(d, S);
            const n0 = await agentCount(),
              fresh = newContinues(S);
            await editJob(d.id, {
              resetAt: iso(Date.now() - 120000),
              dueAt: iso(Date.now() - 60000),
            });
            await fresh.one();
            await waitFor(async () => !(await jobOf(d.id)), "row cleared", 240000, 1000);
            const n1 = await agentCount();
            const tl = (await timelineText(d.id)).join("\n");
            assert.ok(tl.includes(DEFAULT_MARK), "continue not in the same agent timeline");
            const h = (await readHistory()).find(
              (e) => e.agentId === d.id && e.outcome === "continued",
            );
            assert.ok(h && h.trigger === undefined, "history " + JSON.stringify(h));
            return `1 continue, agent count ${n0} -> ${n1}, continue text found in the same agent timeline, history continued (no trigger); due moved by editing jobs.json, fired by the real tick`;
          },
        );
        const e = await mkAgent("Turned off");
        await step(8, S, "a reservation turned off is skipped at its due time", async () => {
          const jobE = await hit(e, S);
          assert.deepEqual(
            await rpc("auto-resume.set-enabled", {
              agentId: e.id,
              id: jobE.id,
              dueAt: jobE.dueAt,
              enabled: false,
            }),
            { changed: true },
          );
          const fresh = newContinues(S);
          await editJob(e.id, {
            resetAt: iso(Date.now() - 120000),
            dueAt: iso(Date.now() - 60000),
          });
          await waitFor(
            async () =>
              (await readHistory()).some((h) => h.agentId === e.id && h.outcome === "skipped"),
            "skipped",
            240000,
            1000,
          );
          fresh.none();
          assert.equal(await jobOf(e.id), undefined);
          return "history skipped, job removed, 0 continues";
        });
        if (!MIN) {
          await checkProviderOff(S, "claude-sub", "Provider off");
          const g = await mkAgent("New message");
          await step(10, S, "a new user message cancels the reservation", async () => {
            await hit(g, S);
            await resources.client.sendAgentMessage(g.id, "Actually, here is a new instruction.");
            await waitFor(
              async () =>
                (await readHistory()).some((h) => h.agentId === g.id && h.outcome === "canceled"),
              "canceled",
              120000,
              1000,
            );
            assert.equal(await jobOf(g.id), undefined);
            return (
              "history " +
              (await readHistory())
                .filter((h) => h.agentId === g.id)
                .map((h) => `${h.outcome}/${h.reason}`)
                .join(",")
            );
          });
          if (UI) {
            const m = await import(pathToFileURL(join(here, "ui-steps.mjs")));
            await m.uiPhase({
              modelUrl,
              step,
              note,
              rpc,
              mkAgent,
              hit,
              setUsage,
              jobOf,
              editJob,
              readJobs,
              readHistory,
              newContinues,
              writeSettings,
              waitFor,
              sleep,
              origin: `http://${host.target}`,
              out,
              home,
            });
          }
          await checkStartupScan(S, "claude", "Missed while disabled");
          await checkClosedAgent(S, "claude", "Closed by a restart");
        }
      }

      // OpenCode has no reset in its limit message; items 19a-19c cover it.
      const limited = [];
      for (const S of suites.filter((s) => s !== "claude" && s !== "opencode")) {
        const a = await mkAgent(`${S} limit`, S);
        let job;
        await step(3, S, `real ${S} CLI limit -> reservation at stated reset + 2 min`, async () => {
          const reserved = await scenario.limitReserved(S, a);
          job = reserved.job;
          return reserved.evidence;
        });
        if (!job) continue;
        const tickAgent = await mkAgent(`${S} tick`, S);
        const tickJob = args["upgrade-cli"] ? await hit(tickAgent, S, limitWith(S, 7200)) : null;
        limited.push({ S, manual: { agent: a, job }, tick: { agent: tickAgent, job: tickJob } });
      }
      if (args["upgrade-cli"] && limited.length) {
        const upgraded = await step(
          "upgrade",
          "plugin",
          "saved reservations survive restarting the daemon on the newer Paseo",
          () => scenario.upgrade(host, limited, args["upgrade-cli"]),
        );
        // Items 6 and 7 must not run after a failed upgrade: they would test whatever daemon is left and prove nothing
        // about the upgrade.
        if (!upgraded) {
          note("upgrade", "plugin", "items 6 and 7 not run", "the upgrade step failed");
          limited.length = 0;
        }
      }
      for (const {
        S,
        manual: { agent: a, job },
        tick: { agent: b, job: tickJob },
      } of limited) {
        await step(6, S, "Resume now sends exactly one continue (manual)", async () =>
          noted(6, S, await scenario.resumeNow(S, a, job)),
        );
        await step(7, S, "tick sends exactly one continue to the same agent", async () =>
          noted(7, S, await scenario.tick(S, b, tickJob ?? (await hit(b, S, limitWith(S, 7200))))),
        );
        if (!MIN) {
          await checkProviderOff(S, S, `${S} provider off`);
          await checkStartupScan(S, S, `${S} missed while disabled`);
          await checkClosedAgent(S, S, `${S} closed by a restart`);
        }
      }

      if (!MIN && suites.includes("claude") && wants(17)) {
        const mkBg = async (title) => mkAgent(title, "claude", { background: true });
        const listed = async (id, options) => {
          const r = await resources.client.fetchAgents(options);
          return (r.entries ?? r.agents ?? []).some((a) => a.id === id);
        };
        const waitForRescan = async (agentId, idsBefore, resetInSec) => {
          const lim = allRequests()
            .filter((r) => r.api === "claude" && r.mode === "limit")
            .at(-1);
          assert.ok(lim, "no claude limit request to compare the rescan row with");
          const expectedReset = Date.parse(lim.t) + resetInSec * 1000;
          const row = await waitFor(
            async () => {
              const j = await jobOf(agentId);
              return j?.state === "pending" && !idsBefore.has(j.id) ? j : null;
            },
            `switch-on rescan for ${agentId}`,
            30000,
            500,
          );
          assert.equal(row.background, true, "rescan row background: " + JSON.stringify(row));
          assert.ok(
            Math.abs(Date.parse(row.resetAt) - expectedReset) < 90000,
            `rescan resetAt ${row.resetAt} vs ~${iso(expectedReset)}`,
          );
          return { row, expectedReset };
        };
        let bgA, bgC;
        await step(
          17,
          "claude-bg",
          "17a background agents are skipped while the switch is off, and a pending one is swept when it is turned off",
          async () => {
            await setResumeBackground(false);
            bgA = await mkBg("Background off");
            assert.equal((await readAgent(bgA.id)).background, true, "the agent is not background");
            assert.equal(
              await listed(bgA.id),
              false,
              "the background agent is in the default agent list",
            );
            await stopAtLimit(bgA, "claude", { mode: "limit", resetInSec: 5400 });
            assert.equal(
              await jobOf(bgA.id),
              undefined,
              "reservation made while the switch was off",
            );
            assert.ok(
              !(await readHistory()).some((h) => h.agentId === bgA.id),
              "history written while the switch was off",
            );

            const idsBeforeOn = new Set((await readJobs()).map((job) => job.id));
            await setResumeBackground(true);
            // Turning the switch on starts a rescan, which reserves the stop made while the switch was off. That row must be
            // awaited here, or `hit` could take it for the row of the next send.
            const rescan = await waitForRescan(bgA.id, idsBeforeOn, 5400);
            const cancelsBefore = (await readHistory()).filter(
              (h) => h.agentId === bgA.id && h.outcome === "canceled" && h.reason === "new_message",
            ).length;
            const job = await hit(bgA, "claude", { mode: "limit", resetInSec: 5400 });
            assert.equal(
              job.background,
              true,
              "stored row: " + JSON.stringify({ background: job.background }),
            );
            assert.notEqual(
              job.id,
              rescan.row.id,
              "the new stop kept the rescan row instead of replacing it",
            );
            const cancelsAfter = (await readHistory()).filter(
              (h) => h.agentId === bgA.id && h.outcome === "canceled" && h.reason === "new_message",
            ).length;
            assert.equal(
              cancelsAfter,
              cancelsBefore + 1,
              "the rescan row was not canceled as a newer message",
            );
            await setResumeBackground(false);
            await waitFor(
              async () =>
                (await readHistory()).some(
                  (h) => h.agentId === bgA.id && h.reason === "background_off",
                ),
              "background_off sweep",
              30000,
              1000,
            );
            assert.equal(
              await jobOf(bgA.id),
              undefined,
              "row kept after the switch was turned off",
            );
            return `off: background limit made no reservation and wrote no history; switch on: rescan reserved the stop made while off (${rescan.row.resetAt}), then the new stop replaced it (canceled/new_message, id ${rescan.row.id.slice(0, 8)} -> ${job.id.slice(0, 8)}); off again: canceled/background_off at once, row gone`;
          },
        );
        await step(
          17,
          "claude-bg",
          "17b with the switch on, the tick continues a background agent exactly once, in the same agent",
          async () => {
            assert.ok(bgA, "17a did not create the background agent");
            const idsBeforeOn = new Set((await readJobs()).map((job) => job.id));
            await setResumeBackground(true);
            // The last stop of 17a is still recent enough to be scanned, so turning the switch on reserves it again. That row
            // must be awaited here, or `hit` could take it for the row of the next send.
            const rescan = await waitForRescan(bgA.id, idsBeforeOn, 5400);
            const cancelsBefore = (await readHistory()).filter(
              (h) => h.agentId === bgA.id && h.outcome === "canceled" && h.reason === "new_message",
            ).length;
            const job = await hit(bgA, "claude", { mode: "limit", resetInSec: 5400 });
            assert.equal(job.background, true);
            assert.notEqual(
              job.id,
              rescan.row.id,
              "the new stop kept the rescan row instead of replacing it",
            );
            const cancelsAfter = (await readHistory()).filter(
              (h) => h.agentId === bgA.id && h.outcome === "canceled" && h.reason === "new_message",
            ).length;
            assert.equal(
              cancelsAfter,
              cancelsBefore + 1,
              "the rescan row was not canceled as a newer message",
            );
            const fresh = newContinues("claude");
            await editJob(bgA.id, {
              resetAt: iso(Date.now() - 120000),
              dueAt: iso(Date.now() - 60000),
            });
            await fresh.one();
            await waitFor(async () => !(await jobOf(bgA.id)), "row cleared", 240000, 1000);
            assert.ok(
              (await timelineText(bgA.id)).join("\n").includes(DEFAULT_MARK),
              "continue not in the background agent timeline",
            );
            return `switch on: rescan reserved 17a's last stop (${rescan.row.resetAt}), then the new stop replaced it; tick: 1 continue, row cleared, continue text in the same background agent timeline; still hidden from the default list: ${!(await listed(bgA.id))}`;
          },
        );
        await step(
          17,
          "claude-bg",
          "17c with the switch on, the startup scan finds a NEW background agent stopped while the plugin was off",
          async () => {
            await setResumeBackground(true);
            bgC = await mkBg("Background missed while disabled");
            assert.equal(
              (await readAgent(bgC.id)).background,
              true,
              "the second agent is not background",
            );
            await resources.client.disablePlugin(PLUGIN);
            try {
              await stopAtLimit(bgC, "claude", { mode: "limit", resetInSec: 4 * 3600 });
              assert.equal(
                await jobOf(bgC.id),
                undefined,
                "reservation made while the plugin was disabled",
              );
            } finally {
              await setModel("claude", { mode: "text" });
              await resources.client.enablePlugin(PLUGIN);
            }
            const job = await waitFor(
              async () => {
                await rpc("auto-resume.list").catch(() => {});
                const j = await jobOf(bgC.id);
                return j?.state === "pending" ? j : null;
              },
              "scan reservation for a background agent",
              240000,
              3000,
            );
            assert.equal(
              job.background,
              true,
              "stored row: " + JSON.stringify({ background: job.background }),
            );
            return `no job while disabled; after enable the scan created one with background=true: due ${job.dueAt} (resetAt ${job.resetAt})`;
          },
        );
        try {
          const jobs = (await rpc("auto-resume.list")).jobs;
          const agent = bgC ? await readAgent(bgC.id) : null;
          note(
            17,
            "claude-bg",
            "17d background agent: plugin list RPC and agent list visibility",
            JSON.stringify({
              agentId: bgC?.id ?? null,
              reservationInPluginList: !!jobs.find((j) => j.agentId === bgC?.id),
              backgroundOnThatRow: jobs.find((j) => j.agentId === bgC?.id)?.background ?? null,
              pluginListJobCount: jobs.length,
              shownByDefaultAgentList: bgC ? await listed(bgC.id) : null,
              shownWithIncludeBackground: bgC
                ? await listed(bgC.id, { includeBackground: true })
                : null,
              shownWithFilterIncludeBackground: bgC
                ? await listed(bgC.id, { filter: { includeBackground: true } })
                : null,
              fetchAgentStatus: agent?.status ?? null,
              fetchAgentBackground: agent?.background ?? null,
            }),
          );
        } catch (e) {
          note(
            17,
            "claude-bg",
            "17d background agent: plugin list RPC and agent list visibility",
            "unreadable: " + (e?.message ?? e),
          );
        }
        await setResumeBackground(false);
      }

      const restartObservation = async (id) => {
        const { status, lastError } = await readAgent(id);
        return { status, lastError: lastError ?? null };
      };
      const restartCase = async (name, provider, { recovery, crash, due }) => {
        const a = await mkAgent(name, provider);
        const R = await hit(a, API[provider], limitWith(provider, 4 * 3600));
        assert.ok(R, "no reservation to start the case");
        const rId = R.id;
        await resources.client.disablePlugin(PLUGIN);
        await setModel(API[provider], { mode: "hang", delayMs: 150000 });
        await resources.client.sendAgentMessage(a.id, "Keep working while the daemon stops.");
        await waitFor(
          async () => (await agentStatus(a.id)) === "running",
          "a turn running when the daemon stops",
          120000,
          500,
        );
        await resources.client.enablePlugin(PLUGIN);
        await sleep(8000);
        const kept = await jobOf(a.id);
        assert.ok(
          kept && kept.id === rId,
          "the reservation was lost while the plugin was off: " + JSON.stringify(kept),
        );
        const agentBefore = await restartObservation(a.id);
        await writeDaemonConfig({ resumeOnStartup: recovery, resumePrompt: RECOVERY_MARK });
        // The daemon reads the setting when it captures running agents at a graceful stop, so the
        // running daemon has to learn about the edit before it stops.
        await paseo("reload").catch(() => {});
        await sleep(3000);
        if (crash) await resources.crash();
        else await resources.stop();
        await setModel(API[provider], { mode: "text" });
        if (due)
          await editJob(a.id, {
            resetAt: iso(Date.now() - 120000),
            dueAt: iso(Date.now() - 60000),
          });
        const fresh = newContinues(provider),
          rec0 = recoveryPrompts(provider);
        await resources.start();
        // On older hosts a list poll supplies the connection the restarted plugin's tick needs; keep polling while recovery
        // and the tick settle.
        for (const until = Date.now() + 150000; Date.now() < until;) {
          await rpc("auto-resume.list").catch(() => {});
          await sleep(3000);
        }
        const out = {
          case: name,
          provider,
          recovery,
          crash,
          due,
          recoveryPrompts: recoveryPrompts(provider) - rec0,
          pluginContinues: fresh.count(),
          reservationLeft: await jobOf(a.id).then((j) => (j ? `${j.id} due ${j.dueAt}` : null)),
          history: (await readHistory())
            .filter((h) => h.agentId === a.id)
            .map((h) => `${h.outcome}${h.reason ? "/" + h.reason : ""}`),
          agentBefore,
          agentAfter: await restartObservation(a.id).catch((e) => `unreadable: ${e.message}`),
        };
        out.detail = JSON.stringify(out);
        return out;
      };
      const recoveryStep = (provider, title, opts, want) =>
        step(18, provider, title, async () => {
          const r = await restartCase(`Recovery ${opts.id}`, provider, opts);
          assert.equal(r.recoveryPrompts, want.recovery, `recovery prompts: ${r.detail}`);
          assert.equal(r.pluginContinues, want.continues, `plugin continues: ${r.detail}`);
          assert.equal(r.reservationLeft, null, `reservation left: ${r.detail}`);
          assert.ok(
            r.history.some((h) => h.startsWith("canceled")),
            `no canceled history entry: ${r.detail}`,
          );
          return r.detail;
        });
      if (!MIN && suites.includes("claude") && wants(18)) {
        await recoveryStep(
          "claude",
          "18a recovery on, graceful stop, reservation not due: recovery once, plugin 0, reservation canceled",
          { id: "18a", recovery: true, crash: false, due: false },
          { recovery: 1, continues: 0 },
        );
        await recoveryStep(
          "claude",
          "18b recovery on, crash, reservation due in the past: recovery once, plugin 0, reservation canceled",
          { id: "18b", recovery: true, crash: true, due: true },
          { recovery: 1, continues: 0 },
        );
        await recoveryStep(
          "claude",
          "18c recovery off, graceful stop, reservation due in the past: recovery 0, plugin 0, reservation canceled",
          { id: "18c", recovery: false, crash: false, due: true },
          { recovery: 0, continues: 0 },
        );
      }
      if (!MIN && suites.includes("codex") && wants(18)) {
        await recoveryStep(
          "codex",
          "18d recovery on, graceful stop, reservation not due (codex control): recovery once, plugin 0, reservation canceled",
          { id: "18d", recovery: true, crash: false, due: false },
          { recovery: 1, continues: 0 },
        );
      }

      if (!MIN && suites.includes("opencode") && wants(19)) {
        const mkOpenCode = (title) => mkAgent(title, "opencode");
        let ocA;
        await step(
          19,
          "opencode",
          "19a real opencode CLI limit (fake API) -> reservation; record resetAt and its evidence",
          async () => {
            ocA = await mkOpenCode("OpenCode limit");
            return (await scenario.limitWithoutReset(ocA)).evidence;
          },
        );
        await step(
          19,
          "opencode",
          "19b the tick continues the OpenCode agent exactly once, in the same agent",
          async () => {
            assert.ok(ocA, "19a did not create the agent");
            const fresh = newContinues("opencode");
            await editJob(ocA.id, {
              resetAt: iso(Date.now() - 120000),
              dueAt: iso(Date.now() - 60000),
            });
            await fresh.one();
            await waitFor(async () => !(await jobOf(ocA.id)), "row cleared", 240000, 1000);
            assert.ok(
              (await timelineText(ocA.id)).join("\n").includes(DEFAULT_MARK),
              "continue not in the same agent timeline",
            );
            return `1 continue, row cleared, continue in the same OpenCode agent timeline; history ${(
              await readHistory()
            )
              .filter((h) => h.agentId === ocA.id)
              .map((h) => h.outcome)
              .join(",")}`;
          },
        );
        await step(
          19,
          "opencode",
          "19c startup scan finds an OpenCode stop missed while the plugin was off",
          async () => {
            const b = await mkOpenCode("OpenCode missed while disabled");
            await resources.client.disablePlugin(PLUGIN);
            try {
              await setModel("opencode", { mode: "limit", resetInSec: 3600 });
              await resources.client.sendAgentMessage(b.id, "Work on the task.");
              await waitFor(
                async () =>
                  (await agentStatus(b.id)) !== "running" &&
                  (await timelineText(b.id)).some((l) => /limit|free/i.test(l)),
                "opencode stopped at the limit",
                240000,
                1000,
              );
              await sleep(3000);
              assert.equal(
                await jobOf(b.id),
                undefined,
                "reservation made while the plugin was disabled",
              );
            } finally {
              await setModel("opencode", { mode: "text" });
              await resources.client.enablePlugin(PLUGIN);
            }
            const job = await waitFor(
              async () => {
                await rpc("auto-resume.list").catch(() => {});
                const j = await jobOf(b.id);
                return j?.state === "pending" ? j : null;
              },
              "scan reservation",
              240000,
              3000,
            );
            return `no job while disabled; after enable the scan created one: due ${job.dueAt} (resetAt ${job.resetAt})`;
          },
        );
      }

      if (!MIN && suites.includes("opencode") && wants(20)) {
        const list = (await rpc("auto-resume.providers")).providers.map((p) => `${p.id}/${p.cli}`);
        note(
          20,
          "opencode",
          "auto-resume.providers after the run (item 1 retries discovery now)",
          JSON.stringify({ providers: list }),
        );
      }

      const hist = (await rpc("auto-resume.history")).entries;
      await step(12, "rpc", "history RPC shows the outcomes", async () => {
        const labels = hist.map(
          (h) =>
            `${h.title}: ${h.outcome}${h.reason ? "/" + h.reason : ""}${h.trigger ? " (" + h.trigger + ")" : ""}`,
        );
        assert.ok(labels.length >= 1);
        return labels.join(" ; ");
      });

      await step(
        14,
        "log",
        "daemon log has no plugin errors apart from intended ones",
        async () => {
          // Before the rollback: the older version rightly reports the stored rows it does not know.
          await sleep(5000);
          const { lines, bad } = await pluginErrors();
          const all = (await readFile(daemonLog, "utf8"))
            .split(/\r?\n/)
            .filter((l) => /"level":(50|60)/.test(l))
            .map((l) => {
              try {
                const j = JSON.parse(l);
                return `${j.module ?? ""}: ${String(j.msg ?? "").slice(0, 160)}`;
              } catch {
                return l.slice(0, 160);
              }
            });
          results.push({
            item: 14,
            suite: "log-detail",
            ok: null,
            name: "plugin log lines / level>=50 lines",
            ev: JSON.stringify({ pluginLines: lines.length, bad, level50: all.slice(0, 20) }),
          });
          assert.equal(bad.length, 0, "plugin error lines: " + bad.join(" || "));
          return `${lines.length} [usage-auto-resume] lines (excluding probe), 0 error lines; level>=50 daemon lines: ${all.length}`;
        },
      );

      await step(
        13,
        "claude",
        `roll back to ${OLD_REF}: loads and reads the newer data`,
        async () => {
          const histBefore = await readFile(historyFile, "utf8");
          const upd = await paseo("plugin", "update", PLUGIN, "--ref", OLD_REF, "--yes");
          assert.match(upd, /updated/, upd);
          const rev = await pluginRevision();
          assert.equal(rev, oldRevision, "back on the revision first installed");
          await patchInstalled();
          const jobsBefore = await readFile(jobsFile, "utf8");
          const list = (await rpc("auto-resume.list")).jobs;
          const expectJobs = JSON.parse(jobsBefore).jobs.filter(
            (j) => j.state === "pending",
          ).length;
          assert.ok(
            list.length >= expectJobs,
            `${OLD_REF} lists ${list.length} of ${expectJobs} pending jobs written by the newer version`,
          );
          assert.ok((await rpc("auto-resume.providers")).providers.length > 0);
          await sleep(2000);
          const entriesAfter = JSON.parse(await readFile(historyFile, "utf8")).entries,
            entriesBefore = JSON.parse(histBefore).entries;
          assert.deepEqual(
            entriesAfter.slice(0, entriesBefore.length),
            entriesBefore,
            "history.json entries changed by rollback",
          );
          return `rev ${rev.slice(0, 7)} running; list RPC shows ${list.length} reservations from the newer jobs.json (${expectJobs} pending), providers RPC fine, history.json untouched (v1.2.2 has no history RPC)`;
        },
      );
    }
  } catch (e) {
    log("FATAL", e?.stack ?? e);
    results.push({
      item: "fatal",
      suite: "-",
      ok: false,
      name: "harness",
      ev: String(e?.stack ?? e).slice(0, 800),
    });
  }
  const reqs = existsSync(modelLog) ? allRequests() : [];
  const summary = {
    label,
    paseoVersion: host.version,
    platform: process.platform,
    node: process.version,
    suites,
    eventLoopMaxMs: Math.round(loopDelay.max / 1e6),
    fakeRequestsTotal: reqs.length,
    fakeRequestsCounted: reqs.filter((r) => r.counted).length,
    byApi: Object.fromEntries(
      ["claude", "codex", "agy", "other"].map((k) => [k, reqs.filter((r) => r.api === k).length]),
    ),
    proxyBlockedConnects: readFileSync(proxyLog, "utf8").split("\n").filter(Boolean).length,
    proxyHosts: [...new Set(readFileSync(proxyLog, "utf8").split("\n").filter(Boolean))].slice(
      0,
      12,
    ),
    results,
  };
  await writeFile(join(out, "results.json"), JSON.stringify(summary, null, 2));
  await writeFile(join(out, "daemon.log"), await readFile(daemonLog, "utf8").catch(() => "")).catch(
    () => {},
  );
  await writeFile(join(out, "model.jsonl"), await readFile(modelLog, "utf8").catch(() => "")).catch(
    () => {},
  );
  console.log(
    "SUMMARY " +
      JSON.stringify({
        label,
        loopMaxMs: summary.eventLoopMaxMs,
        fake: summary.fakeRequestsTotal,
        byApi: summary.byApi,
        blocked: summary.proxyBlockedConnects,
        hosts: summary.proxyHosts,
      }),
  );
});
console.log("DONE root=" + root);
if (results.some((r) => r.ok === false)) process.exitCode = 1;

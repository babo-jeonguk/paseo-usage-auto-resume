import assert from "node:assert/strict";
import { API, limitWith } from "./providers.mjs";
import { PLUGIN } from "./session.mjs";
import { iso, sleep, waitFor } from "./waits.mjs";

const RESET_SEC = 7200;
const pastDue = () => ({ resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
// agy ends its turn at once, and a reservation it makes again must be read before a tick changes it.
const settleMs = (S) => (S === "antigravity" ? 45000 : 240000);

// Each scenario throws when the plugin's promise is broken and otherwise returns what it saw.
export function scenarios(s) {
  const {
    resources,
    rpc,
    jobOf,
    editJob,
    readHistory,
    mkAgent,
    hit,
    newContinues,
    agentStatus,
    agentCount,
    timelineText,
    setModel,
    setUsage,
    allRequests,
  } = s;
  const lastLimit = (S) =>
    allRequests()
      .filter((r) => r.api === API[S] && r.mode === "limit")
      .at(-1);

  const limitReserved = async (S, agent, resetSec = RESET_SEC) => {
    const job = await hit(agent, S, limitWith(S, resetSec));
    const lim = lastLimit(S);
    const expected = Date.parse(lim.t) + resetSec * 1000;
    const text = (await timelineText(agent.id))
      .filter((l) => /limit|quota|429/i.test(l))
      .join(" | ");
    assert.ok(
      Math.abs(Date.parse(job.resetAt) - expected) < 5 * 60000,
      `resetAt ${job.resetAt} vs ~${iso(expected)}`,
    );
    assert.equal(Date.parse(job.dueAt) - Date.parse(job.resetAt), 120000);
    return {
      job,
      evidence: `notice [${text.slice(0, 160)}]; resetAt ${job.resetAt}, dueAt ${job.dueAt}; probe ${(await s.probeFor(agent.id)).join(" | ")}; status ${await agentStatus(agent.id)}`,
    };
  };

  // OpenCode's free-limit message carries no reset.
  const limitWithoutReset = async (agent) => {
    const t0 = Date.now();
    const job = await hit(agent, "opencode", { mode: "limit", resetInSec: 3600 });
    await sleep(3000);
    const lim = lastLimit("opencode");
    const expectedRetry = Date.parse(lim.t) + 15 * 60000;
    const text = (await timelineText(agent.id))
      .filter((l) => /limit|quota|429|free/i.test(l))
      .join(" | ");
    assert.equal(
      job.resetAt,
      null,
      `resetAt ${job.resetAt} (the OpenCode free-limit message carries no reset)`,
    );
    assert.ok(
      Math.abs(Date.parse(job.dueAt) - expectedRetry) < 180000,
      `dueAt ${job.dueAt} vs the first 15-minute retry ~${iso(expectedRetry)}`,
    );
    assert.ok(
      text.includes("Free usage limit reached"),
      "no free-limit notice in the timeline: " + text,
    );
    return {
      job,
      evidence: `notice [${text.slice(0, 200)}]; resetAt ${job.resetAt} (no reset in the message; evidence = the free-limit notice only), dueAt ${job.dueAt} (~+15 min retry, request ${lim.t}); reservation after ${Math.round((Date.now() - t0) / 1000)}s; probe ${(await s.probeFor(agent.id)).join(" | ")}; status ${await agentStatus(agent.id)}`,
    };
  };

  const resumeNow = async (S, agent, job, { blocked = S !== "antigravity", call = rpc } = {}) => {
    const fresh = newContinues(S),
      press = () =>
        call("auto-resume.resume-now", { agentId: agent.id, id: job.id, dueAt: job.dueAt });
    if (blocked) {
      const before = await jobOf(agent.id),
        until = iso(Date.now() + 40 * 60000);
      await setUsage({ usage: "limited", until });
      assert.deepEqual(await press(), { result: "used_up", until });
      await setUsage({ usage: "auth" });
      assert.equal((await press()).result, "unverified");
      assert.deepEqual(await jobOf(agent.id), before, "reservation changed by blocked Resume now");
      await sleep(2500);
      fresh.none();
      await setUsage({});
    }
    assert.deepEqual(await press(), { result: "sent" });
    await fresh.one();
    const after = await s.afterContinue(agent.id, job.id, settleMs(S));
    const note = s.judgeContinue(S, after);
    assert.equal(
      (await readHistory()).find((e) => e.agentId === agent.id && e.outcome === "continued")
        ?.trigger,
      "manual",
    );
    return {
      note,
      evidence: `${blocked ? "used_up and unverified blocked first; " : S === "antigravity" ? "no usage check for antigravity; " : ""}sent exactly 1 continue; ${after.text}; history trigger=manual`,
    };
  };

  const tick = async (S, agent, job) => {
    const n0 = await agentCount(),
      fresh = newContinues(S);
    assert.equal(
      (await rpc("auto-resume.list")).jobs.find((j) => j.agentId === agent.id)?.id,
      job.id,
    );
    await editJob(agent.id, pastDue());
    await fresh.one();
    const after = await s.afterContinue(agent.id, job.id, settleMs(S));
    const note = s.judgeContinue(S, after);
    assert.ok(
      after.tail.join("\n").includes(s.defaultMark),
      "continue not in the same agent timeline",
    );
    const n1 = await agentCount();
    assert.equal(n1, n0, "the continue changed the number of agents");
    return {
      note,
      evidence: `1 continue, agent count ${n0} -> ${n1}, continue in the same agent timeline; ${after.text}`,
    };
  };

  const providerOff = async (S, provider, title) => {
    const f = await mkAgent(title, provider);
    await hit(f, S);
    const fresh = newContinues(S);
    await s.writeSettings("providers", 2, { disabledProviders: [provider] });
    let how = "immediately (settings change picked up)";
    const immediate = await waitFor(
      async () =>
        (await readHistory()).some((h) => h.agentId === f.id && h.reason === "provider_off"),
      "provider_off now",
      25000,
      1000,
    ).catch(() => null);
    if (!immediate) {
      how =
        "not pushed on a file edit (Paseo only notifies subscribers for writes through its settings API); cancelled by the due-time check instead";
      await editJob(f.id, pastDue());
      await waitFor(
        async () =>
          (await readHistory()).some((h) => h.agentId === f.id && h.reason === "provider_off"),
        "provider_off at due time",
        200000,
        1000,
      );
    }
    await s.writeSettings("providers", 2, { disabledProviders: [] });
    assert.equal(await jobOf(f.id), undefined);
    await fresh.settledNone();
    return `${provider}: history canceled/provider_off, job gone, nothing sent: ${how}`;
  };

  // Under Manual a reservation stays listed past its time, and only Resume now sends it.
  const manualWaits = async (S, provider, title) => {
    await s.saveProviderSettings({ manualProviders: [provider] });
    try {
      const agent = await mkAgent(title, provider),
        off = await mkAgent(`${title}, off`, provider);
      const planned = await hit(agent, S, limitWith(S, RESET_SEC));
      assert.deepEqual([planned.enabled, planned.waitingForYou], [false, true]);
      const other = await hit(off, S, limitWith(S, RESET_SEC));
      const switchTo = (enabled) =>
        rpc("auto-resume.set-enabled", {
          agentId: off.id,
          id: other.id,
          dueAt: other.dueAt,
          enabled,
        });
      await switchTo(true);
      await switchTo(false);
      const fresh = newContinues(S);
      await editJob(agent.id, pastDue());
      await editJob(off.id, pastDue());
      // The skip of the reservation that was switched off shows that a tick has passed over the waiting one.
      await waitFor(
        async () =>
          (await readHistory()).some((h) => h.agentId === off.id && h.outcome === "skipped"),
        "a tick after the due time",
        200000,
        1000,
      );
      await fresh.settledNone();
      const listed = (await rpc("auto-resume.list")).jobs.find((j) => j.agentId === agent.id);
      assert.equal(listed?.waitingForYou, true, "not listed as waiting after its time");
      const pressed = await resumeNow(S, agent, await jobOf(agent.id), { blocked: false });
      return {
        note: pressed.note,
        evidence: `waiting and unsent after its time; ${pressed.evidence}`,
      };
    } finally {
      await s.saveProviderSettings({ manualProviders: [] });
    }
  };

  const startupScan = async (S, provider, title) => {
    const h = await mkAgent(title, provider);
    await resources.client.disablePlugin(PLUGIN);
    try {
      assert.match(
        await s.paseo("plugin", "ls", PLUGIN),
        /usage-auto-resume\s+\S+\s+no/,
        "plugin not disabled",
      );
      await setModel(API[S], limitWith(S, 4 * 3600));
      await resources.client.sendAgentMessage(h.id, "Work on the task.");
      await waitFor(
        async () =>
          (await agentStatus(h.id)) !== "running" &&
          (await timelineText(h.id)).some((l) => /limit|quota|429/i.test(l)),
        "agent stopped at the limit",
        240000,
        1000,
      );
      await sleep(3000);
      assert.equal(await jobOf(h.id), undefined, "reservation made while plugin disabled");
    } finally {
      // `enablePlugin` must run even when a step in the `try` fails: the plugin would otherwise stay disabled for the
      // items after this one.
      await setModel(API[S], { mode: "text" });
      await resources.client.enablePlugin(PLUGIN);
    }
    // A list poll supplies the shared connection on older hosts. Hosts with their own connection scan without it.
    const job = await waitFor(
      async () => {
        await rpc("auto-resume.list").catch(() => {});
        const j = await jobOf(h.id);
        return j?.state === "pending" ? j : null;
      },
      "scan reservation",
      240000,
      3000,
    );
    return `no job while disabled; after enable the scan created one: due ${job.dueAt} (resetAt ${job.resetAt})`;
  };

  const closedAgent = async (S, provider, title) => {
    const k = await mkAgent(title, provider),
      m = await mkAgent(`${title}, Resume now`, provider);
    await hit(k, S, limitWith(S, 4 * 3600));
    const manual = await hit(m, S, limitWith(S, 4 * 3600));
    // Stands in for Paseo 0.14's one-hour idle close, which a run cannot wait for.
    await resources.stop();
    await resources.start();
    // On Paseo 0.18 and earlier, reading a closed agent's timeline would load the agent again, so only its status may be
    // read before its continue.
    const status = await agentStatus(k.id);
    assert.equal(status, "closed", "agent status after the restart");
    const fresh = newContinues(S);
    await editJob(k.id, pastDue());
    await fresh.one({ afterRestart: true });
    const outcomes = (await readHistory())
      .filter((h) => h.agentId === k.id)
      .map((h) => `${h.outcome}${h.reason ? "/" + h.reason : ""}`);
    assert.deepEqual(outcomes, ["continued"], "history");
    assert.ok(
      (await timelineText(k.id)).join("\n").includes(s.defaultMark),
      "continue not in the same agent timeline",
    );
    assert.equal(await agentStatus(m.id), "closed", "status of the other agent before Resume now");
    const pressed = await resumeNow(S, m, manual, { blocked: false });
    return `status ${status} after the restart; 1 continue reached the model in the same agent's timeline, history continued; Resume now on another closed agent: ${pressed.evidence}`;
  };

  const upgrade = async (host, limited, cliDir) => {
    const from = host.version;
    await resources.stop();
    host.switchTo(cliDir);
    await resources.start();
    const listed = (await rpc("auto-resume.list")).jobs;
    const runtime = [];
    for (const { manual, tick: ticked } of limited) {
      for (const { agent, job } of [manual, ticked]) {
        assert.equal(
          listed.find((j) => j.agentId === agent.id)?.id,
          job.id,
          `${agent.title} kept its reservation`,
        );
      }
      // Reading a conversation need not load the agent. Keep the manual conversation unopened for Resume now.
      assert.equal(
        await agentStatus(ticked.agent.id),
        "closed",
        `${ticked.agent.title} status before its conversation was opened`,
      );
      const saved = await s.timelineRows(ticked.agent.id);
      assert.ok(
        saved.includes(`user_message:${s.taskOf(ticked.agent)}`),
        `${ticked.agent.title} kept its conversation: ${JSON.stringify(saved)}`,
      );
      const status = await agentStatus(ticked.agent.id);
      const [major, minor] = host.version.replace(/^v/, "").split(".").map(Number);
      if (major === 0 && minor < 23)
        assert.equal(status, "idle", `${ticked.agent.title} did not load`);
      else
        assert.ok(
          ["closed", "idle"].includes(status),
          `${ticked.agent.title} after timeline read: ${status}`,
        );
      assert.equal(
        await agentStatus(manual.agent.id),
        "closed",
        `${manual.agent.title} status before Resume now`,
      );
      const info = (await resources.client.fetchAgent(ticked.agent.id))?.agent?.runtimeInfo;
      runtime.push(
        `${status}: ${ticked.job.model ?? "none"} -> ${info?.model ?? "none"}${info?.thinkingOptionId ? " + " + info.thinkingOptionId : ""}`,
      );
    }
    return `Paseo ${from} -> ${host.version}; ${limited.length * 2} reservations listed with the same IDs; tick conversations opened, saved -> runtime model: ${runtime.join(", ")}`;
  };

  // Invited accounts on the real daemon: what each may see and change, and that a refusal leaves the reservation alone.
  const sharedAccess = async (host, S, title) => {
    const CHANGES = ["workspace.read", "workspace.write"];
    const agent = await mkAgent(title, S),
      { job } = await limitReserved(S, agent);
    const elsewhere = (
      await resources.client.createWorkspace({
        source: { kind: "directory", path: s.workspace.workspaceDirectory },
        title: "Out of reach",
      })
    ).workspace;
    const guests = [];
    const invited = async (label, targetPermissions) => {
      const { token } = await resources.client.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: label,
        targetPermissions,
      });
      const client = await host.connectGuest(token, label);
      guests.push(client);
      const { sessions } = await resources.client.listConnectedClients({ includeInternal: true }),
        { sessionId } = sessions.find((entry) => entry.accountLabel === label);
      return {
        call: (method, input = {}) => client.invokePluginRpc(PLUGIN, method, input),
        limitTo: (scope) => resources.client.setAccessSessionScope(sessionId, scope),
      };
    };
    const seenBy = async ({ call }) =>
      (await call("auto-resume.list")).jobs
        .filter((row) => row.agentId === agent.id)
        .map(({ id, editable }) => ({ id, editable }));
    const pin = { agentId: agent.id, id: job.id },
      refusedChange = { ...pin, note: "Refused." };
    try {
      const writer = await invited("Collaborator", ["daemon.read", ...CHANGES]),
        reader = await invited("Reader", ["workspace.read"]);
      assert.deepEqual(await seenBy({ call: rpc }), [{ id: job.id, editable: true }], "the owner");
      assert.deepEqual(await seenBy(writer), [{ id: job.id, editable: true }], "the collaborator");
      assert.deepEqual(
        await seenBy(reader),
        [{ id: job.id, editable: false }],
        "the read-only account",
      );

      await assert.rejects(reader.call("auto-resume.set-note", refusedChange), {
        code: "access_denied",
      });
      for (const { call } of [writer, reader])
        await assert.rejects(call("auto-resume.providers"), { code: "access_denied" });

      await writer.limitTo({ workspaceIds: [elsewhere.id] });
      assert.deepEqual(await seenBy(writer), [], "a conversation out of reach");
      await assert.rejects(
        writer.call("auto-resume.set-note", refusedChange),
        /USAGE_AUTO_RESUME_ACCESS_DENIED/,
      );
      await assert.rejects(
        writer.call("auto-resume.resume-now", { ...pin, dueAt: job.dueAt }),
        /USAGE_AUTO_RESUME_ACCESS_DENIED/,
      );
      const { _latencyMs, ...before } = job;
      assert.deepEqual(await jobOf(agent.id), before, "reservation changed by a refused account");

      await writer.limitTo(null);
      assert.equal(
        (await writer.call("auto-resume.set-note", { ...pin, note: "From a collaborator." }))
          .changed,
        true,
      );
      assert.equal((await jobOf(agent.id)).note, "From a collaborator.");
      const pressed = await resumeNow(S, agent, job, { blocked: false, call: writer.call });
      assert.ok(
        (await reader.call("auto-resume.history")).entries.some(
          (entry) => entry.agentId === agent.id && entry.outcome === "continued",
        ),
        "the read-only account sees the result",
      );
      return {
        note: pressed.note,
        evidence: `the collaborator changed and resumed it, the read-only account only saw it, out of reach it was hidden and refused; ${pressed.evidence}`,
      };
    } finally {
      for (const client of guests) await client.close();
    }
  };

  return {
    limitReserved,
    limitWithoutReset,
    resumeNow,
    tick,
    providerOff,
    manualWaits,
    startupScan,
    closedAgent,
    upgrade,
    sharedAccess,
  };
}

import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createChangeFeed, createChangeSubscriptions } from "./server/changes";
import { createHistoryStore } from "./server/reservations/history";
import { createPaseoBinder } from "./server/paseo/paseo-adapter";
import { discoverGateway, discoverProviders } from "./server/accounts/providers";
import { createResumer } from "./server/resumer";
import { createJobStore } from "./server/reservations/store";
import { changesSubscription, discoverGatewayRpc, listHistoryRpc, listProvidersRpc, listScheduledRpc, rescheduleRpc, resumeNowRpc, setAllEnabledRpc, setEnabledRpc, setNoteRpc } from "./shared/rpc";
import { providerSettings, resumeSettings } from "./shared/settings";

const TICK_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(providerSettings);
  const promptSettings = server.registerSettings(resumeSettings);
  // The tick reads these on every send; the same failure is reported once, not every time.
  let resumeError: string | null = null;
  // Every write to a store pushes a revision, so open screens and composer pills refetch at once.
  const changes = createChangeFeed();
  const changeSubscriptions = createChangeSubscriptions(changes);
  const notifyChange = () => changes.notify();
  const bind = createPaseoBinder();
  const resumer = createResumer({
    store: createJobStore(undefined, notifyChange),
    history: createHistoryStore({ onChange: notifyChange }),
    readSettings: async () => {
      const current = await settings.read();
      if (current.status === "ready") return current.values;
      console.error("[usage-auto-resume] settings unreadable; automatic resumes are waiting", current.error);
      return null;
    },
    // Unreadable values still send the built-in prompt; overload retries wait for them.
    readResumeSettings: async () => {
      const current = await promptSettings.read().catch((error: unknown) => ({ status: "invalid" as const, error: String(error) }));
      if (current.status === "ready") {
        resumeError = null;
        return current.values;
      }
      if (current.error !== resumeError) {
        console.error("[usage-auto-resume] resume settings unreadable; sending the built-in prompt, overload retries waiting", current.error);
      }
      resumeError = current.error;
      return null;
    },
  });
  const report = (error: unknown) => console.error("[usage-auto-resume] hook failed", String(error));
  void resumer.recover();

  // Turning background resumption on can reveal stops earlier scans skipped, so it rescans.
  let resumeBackground = false;
  const onProviderSettings = (current: Awaited<ReturnType<typeof settings.read>>) => {
    resumer.providerSettingsChanged(current.status === "ready" ? current.values : null);
    const on = current.status === "ready" && current.values.resumeBackground;
    const turnedOn = on && !resumeBackground;
    resumeBackground = on;
    if (turnedOn) void resumer.scanIfAttached().catch(report);
    void resumer.reconcileProviders().catch(report);
  };

  // Hooks return at once: detection reads the agent and usage, which must not hold up the daemon.
  const stops = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) => void resumer.rememberSession(request, bind(paseo))),
    settings.subscribe(onProviderSettings),
    promptSettings.subscribe(() => void resumer.reconcileOverload().catch(report)),
    server.addHook("agent.turn.before", async (event, { paseo }) => {
      const host = bind(paseo);
      void resumer.attach(host);
      void resumer.onTurnStarted(event.agent, host).catch(report);
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      const host = bind(paseo);
      void resumer.attach(host);
      void resumer.onTurnEnded(event, host).catch(report);
    }),
    server.addHook("agent.archive.after", async (event, { paseo }) => {
      void resumer.attach(bind(paseo));
      void resumer.forget(event.agent.id).catch(report);
    }),
    server.addHook("agent.permission.before", async (_event, { paseo }) => void resumer.attach(bind(paseo))),
    server.addHook("agent.create.after", async (_event, { paseo }) => void resumer.attach(bind(paseo))),
    server.addHook("agent.close.after", async (event, { paseo }) => {
      resumer.sessionClosed(event.agent.id);
      void resumer.attach(bind(paseo));
    }),
  ];
  // Live updates: a subscription is told the revision as it opens and after a store write, then refetches.
  server.handle(changesSubscription, (_input, { paseo, push, signal }) => {
    void resumer.attach(bind(paseo));
    changeSubscriptions.listen((revision) => {
      void push({ revision }).catch((error) => console.error("[usage-auto-resume] could not push a change", String(error)));
    }, signal);
  });
  // Opening the screen also hands over the API, so a restart never waits on agent activity alone.
  server.handle(listScheduledRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void resumer.attach(host);
    return { jobs: await resumer.listScheduled(host) };
  });
  server.handle(listHistoryRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void resumer.attach(host);
    return { entries: await resumer.listHistory(host) };
  });
  server.handle(listProvidersRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void resumer.attach(host);
    return { providers: await discoverProviders(host) };
  });
  server.handle(discoverGatewayRpc, async (provider, { paseo }) => {
    const host = bind(paseo);
    void resumer.attach(host);
    return discoverGateway(host, provider);
  });
  server.handle(setEnabledRpc, async ({ agentId, id, dueAt, enabled }, { paseo }) => {
    void resumer.attach(bind(paseo));
    return { changed: await resumer.setEnabled(agentId, { id, dueAt }, enabled) };
  });
  server.handle(setAllEnabledRpc, async ({ enabled, jobs }, { paseo }) => {
    void resumer.attach(bind(paseo));
    return { changed: await resumer.setAllEnabled(enabled, jobs) };
  });
  server.handle(rescheduleRpc, async ({ agentId, id, dueAt, newDueAt }, { paseo }) => {
    void resumer.attach(bind(paseo));
    return resumer.reschedule(agentId, { id, dueAt }, newDueAt);
  });
  server.handle(setNoteRpc, async ({ agentId, id, note }, { paseo }) => {
    void resumer.attach(bind(paseo));
    return resumer.setNote(agentId, { id }, note);
  });
  server.handle(resumeNowRpc, async ({ agentId, id, dueAt }, { paseo }) => {
    const host = bind(paseo);
    void resumer.attach(host);
    return resumer.resumeNow(host, agentId, { id, dueAt });
  });
  const timer = setInterval(() => void resumer.tick().catch(report), TICK_MS);

  return () => {
    clearInterval(timer);
    for (const stop of stops) stop();
    // Subscriptions still open at a plugin stop release their listeners here.
    changeSubscriptions.clear();
  };
}

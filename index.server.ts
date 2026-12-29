import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createChangeFeed, createChangeSubscriptions } from "./server/changes";
import { createHistoryStore } from "./server/reservations/history";
import { attachBackgroundPaseo, createPaseoBinder } from "./server/paseo/paseo-adapter";
import { discoverGateway, discoverProviders } from "./server/accounts/providers";
import { createResumer } from "./server/resumer";
import { createJobStore } from "./server/reservations/store";
import { changesSubscription, discoverGatewayRpc, listHistoryRpc, listProvidersRpc, listScheduledRpc, rescheduleRpc, resumeNowRpc, setAllEnabledRpc, setEnabledRpc, setNoteRpc } from "./shared/rpc";
import { providerSettings, resumeSettings } from "./shared/settings";

const TICK_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(providerSettings);
  const promptSettings = server.registerSettings(resumeSettings);
  let resumeError: string | null = null;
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
  // COMPAT(serverPaseo): added in v0.23.0; at that floor attach bind(server.paseo) here and delete attachShared sites.
  const attachShared = attachBackgroundPaseo(server, bind, resumer.attach);

  // Turning background resumption on must start a scan: stops of background agents were skipped while it was off, and
  // they could otherwise stay without a reservation until the next plugin start.
  let resumeBackground = false;
  const onProviderSettings = (current: Awaited<ReturnType<typeof settings.read>>) => {
    resumer.providerSettingsChanged(current.status === "ready" ? current.values : null);
    const on = current.status === "ready" && current.values.resumeBackground;
    const turnedOn = on && !resumeBackground;
    resumeBackground = on;
    if (turnedOn) void resumer.scanIfAttached().catch(report);
    void resumer.reconcileProviders().catch(report);
  };

  // Hook callbacks must not await the resumer: reading an agent and its usage can take seconds, and a hook that waits
  // holds up the daemon.
  const stops = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) => void resumer.rememberSession(request, bind(paseo))),
    settings.subscribe(onProviderSettings),
    promptSettings.subscribe(() => void resumer.reconcileOverload().catch(report)),
    server.addHook("agent.turn.before", async (event, { paseo }) => {
      const host = bind(paseo);
      void attachShared?.(host);
      void resumer.onTurnStarted(event.agent, host).catch(report);
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      const host = bind(paseo);
      void attachShared?.(host);
      void resumer.onTurnEnded(event, host).catch(report);
    }),
    server.addHook("agent.archive.after", async (event, { paseo }) => {
      void attachShared?.(bind(paseo));
      void resumer.forget(event.agent.id).catch(report);
    }),
    // COMPAT(serverPaseo): added in v0.23.0; remove these two attachment-only hooks once floor >= v0.23.0.
    ...(attachShared ? [
      server.addHook("agent.permission.before", async (_event, { paseo }) => void attachShared(bind(paseo))),
      server.addHook("agent.create.after", async (_event, { paseo }) => void attachShared(bind(paseo))),
    ] : []),
    server.addHook("agent.close.after", async (event, { paseo }) => {
      resumer.sessionClosed(event.agent.id);
      void attachShared?.(bind(paseo));
    }),
  ];
  server.handle(changesSubscription, (_input, { paseo, push, signal }) => {
    void attachShared?.(bind(paseo));
    changeSubscriptions.listen((revision) => {
      void push({ revision }).catch((error) => console.error("[usage-auto-resume] could not push a change", String(error)));
    }, signal);
  });
  server.handle(listScheduledRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void attachShared?.(host);
    return { jobs: await resumer.listScheduled(host) };
  });
  server.handle(listHistoryRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void attachShared?.(host);
    return { entries: await resumer.listHistory(host) };
  });
  server.handle(listProvidersRpc, async (_input, { paseo }) => {
    const host = bind(paseo);
    void attachShared?.(host);
    return { providers: await discoverProviders(host) };
  });
  server.handle(discoverGatewayRpc, async (provider, { paseo }) => {
    const host = bind(paseo);
    void attachShared?.(host);
    return discoverGateway(host, provider);
  });
  server.handle(setEnabledRpc, async ({ agentId, id, dueAt, enabled }, { paseo }) => {
    void attachShared?.(bind(paseo));
    return { changed: await resumer.setEnabled(agentId, { id, dueAt }, enabled) };
  });
  server.handle(setAllEnabledRpc, async ({ enabled, jobs }, { paseo }) => {
    void attachShared?.(bind(paseo));
    return { changed: await resumer.setAllEnabled(enabled, jobs) };
  });
  server.handle(rescheduleRpc, async ({ agentId, id, dueAt, newDueAt }, { paseo }) => {
    void attachShared?.(bind(paseo));
    return resumer.reschedule(agentId, { id, dueAt }, newDueAt);
  });
  server.handle(setNoteRpc, async ({ agentId, id, note }, { paseo }) => {
    void attachShared?.(bind(paseo));
    return resumer.setNote(agentId, { id }, note);
  });
  server.handle(resumeNowRpc, async ({ agentId, id, dueAt }, { paseo }) => {
    const host = bind(paseo);
    void attachShared?.(host);
    return resumer.resumeNow(host, agentId, { id, dueAt });
  });
  const timer = setInterval(() => void resumer.tick().catch(report), TICK_MS);

  return () => {
    clearInterval(timer);
    for (const stop of stops) stop();
    changeSubscriptions.clear();
  };
}

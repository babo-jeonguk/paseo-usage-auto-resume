import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createChangeFeed, createChangeSubscriptions } from "./server/changes";
import { createHistoryStore } from "./server/reservations/history";
import {
  admitting,
  callerPaseo,
  ownConnection,
  READ_PERMISSION,
  WRITE_PERMISSION,
  type CallerContext,
  type CallerPaseo,
} from "./server/paseo/access";
import { attachBackgroundPaseo, createPaseoBinder } from "./server/paseo/paseo-adapter";
import { discoverGateway, discoverProviders } from "./server/accounts/providers";
import { createResumer } from "./server/resumer";
import { createJobStore } from "./server/reservations/store";
import {
  changesSubscription,
  discoverGatewayRpc,
  dismissRpc,
  listHistoryRpc,
  listProvidersRpc,
  listScheduledRpc,
  rescheduleRpc,
  resumeNowRpc,
  setAllEnabledRpc,
  setEnabledRpc,
  setNoteRpc,
} from "./shared/rpc";
import { providerSettings, resumeSettings } from "./shared/settings";

const TICK_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(providerSettings);
  const promptSettings = server.registerSettings(resumeSettings);
  let resumeError: string | null = null;
  const changes = createChangeFeed();
  const changeSubscriptions = createChangeSubscriptions(changes);
  const notifyChange = (agentId: string) => changes.notify(agentId);
  const bind = createPaseoBinder();
  const resumer = createResumer({
    store: createJobStore(undefined, notifyChange),
    history: createHistoryStore({ onChange: notifyChange }),
    readSettings: async () => {
      const current = await settings.read();
      if (current.status === "ready") return current.values;
      console.error(
        "[usage-auto-resume] settings unreadable; automatic resumes are waiting",
        current.error,
      );
      return null;
    },
    readResumeSettings: async () => {
      const current = await promptSettings
        .read()
        .catch((error: unknown) => ({ status: "invalid" as const, error: String(error) }));
      if (current.status === "ready") {
        resumeError = null;
        return current.values;
      }
      if (current.error !== resumeError) {
        console.error(
          "[usage-auto-resume] resume settings unreadable; sending the built-in prompt, overload retries waiting",
          current.error,
        );
      }
      resumeError = current.error;
      return null;
    },
  });
  const report = (error: unknown) =>
    console.error("[usage-auto-resume] hook failed", String(error));
  void resumer.recover();
  // COMPAT(serverPaseo): added in v0.23.0; at that floor attach bind(server.paseo) here and delete attachShared sites.
  const attachShared = attachBackgroundPaseo(server, bind, resumer.attach);
  const own = ownConnection(server);
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 make `service` required.
  const service = own ? bind(own) : undefined;
  const caller = (context: CallerContext): CallerPaseo => {
    const host = callerPaseo(bind, context, service);
    void attachShared?.(host);
    return host;
  };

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
    server.addHook(
      "agent.open.before",
      async ({ request }, { paseo }) => void resumer.rememberSession(request, bind(paseo)),
    ),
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
    ...(attachShared
      ? [
          server.addHook(
            "agent.permission.before",
            async (_event, { paseo }) => void attachShared(bind(paseo)),
          ),
          server.addHook(
            "agent.create.after",
            async (_event, { paseo }) => void attachShared(bind(paseo)),
          ),
        ]
      : []),
    server.addHook("agent.close.after", async (event, { paseo }) => {
      resumer.sessionClosed(event.agent.id);
      void attachShared?.(bind(paseo));
    }),
  ];
  server.handle(admitting(server, changesSubscription, READ_PERMISSION), (_input, context) => {
    const host = caller(context);
    return changeSubscriptions.listen({
      push: (revision) => context.push({ revision }),
      signal: context.signal,
      account: host.account,
    });
  });
  server.handle(admitting(server, listScheduledRpc, READ_PERMISSION), async (_input, context) => {
    return { jobs: await resumer.listScheduled(caller(context)) };
  });
  server.handle(admitting(server, listHistoryRpc, READ_PERMISSION), async (_input, context) => {
    return { entries: await resumer.listHistory(caller(context)) };
  });
  server.handle(listProvidersRpc, async (_input, context) => {
    return { providers: await discoverProviders(caller(context)) };
  });
  server.handle(discoverGatewayRpc, async (provider, context) => {
    return discoverGateway(caller(context), provider);
  });
  server.handle(
    admitting(server, setEnabledRpc, WRITE_PERMISSION),
    async ({ agentId, id, dueAt, enabled }, context) => {
      return {
        changed: await resumer.setEnabled(agentId, { id, dueAt }, enabled, caller(context).account),
      };
    },
  );
  server.handle(
    admitting(server, dismissRpc, WRITE_PERMISSION),
    async ({ agentId, id, dueAt }, context) => {
      return {
        changed: await resumer.dismiss(agentId, { id, dueAt }, caller(context).account),
      };
    },
  );
  server.handle(
    admitting(server, setAllEnabledRpc, WRITE_PERMISSION),
    async ({ enabled, jobs }, context) => {
      return { changed: await resumer.setAllEnabled(enabled, jobs, caller(context).account) };
    },
  );
  server.handle(
    admitting(server, rescheduleRpc, WRITE_PERMISSION),
    async ({ agentId, id, dueAt, newDueAt }, context) => {
      return resumer.reschedule(agentId, { id, dueAt }, newDueAt, caller(context).account);
    },
  );
  server.handle(
    admitting(server, setNoteRpc, WRITE_PERMISSION),
    async ({ agentId, id, note }, context) => {
      return resumer.setNote(agentId, { id }, note, caller(context).account);
    },
  );
  server.handle(
    admitting(server, resumeNowRpc, WRITE_PERMISSION),
    async ({ agentId, id, dueAt }, context) => {
      return resumer.resumeNow(caller(context), agentId, { id, dueAt });
    },
  );
  const timer = setInterval(() => void resumer.tick().catch(report), TICK_MS);

  return () => {
    clearInterval(timer);
    for (const stop of stops) stop();
    changeSubscriptions.clear();
  };
}

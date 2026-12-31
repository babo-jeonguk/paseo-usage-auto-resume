import { forGatewayCheck, type SubscriptionReader } from "./accounts/account-request";
import type { CallerPaseo } from "./paseo/access";
import type { Paseo } from "./paseo/paseo";
import {
  subscriptionModel,
  titleOf,
  type AgentTimelineEntry,
  type AgentTimelineItem,
  type PaseoAgent,
} from "./paseo/paseo-types";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { API_ROUTE, canceled, NEW_MESSAGE, turnAction } from "./reservations/decisions";
import {
  evidenceAtStop,
  pinned,
  planFor,
  type Pin,
  type Plan,
  type Retire,
} from "./reservations/reservation";
import { createReservationDelivery } from "./reservations/reservation-delivery";
import { createSettingsRetirement } from "./reservations/settings-retirement";
import { createStoredReservations } from "./reservations/stored-reservations";
import {
  createLiveTurns,
  type LivePermit,
  type LiveStopOpportunity,
} from "./stops/turn-observation";
import { detectLimitStop } from "./stops/limit";
import { latestPromptEvidence } from "./stops/timeline";
import type { ResumeNowResult } from "../shared/rpc";
import type { HistoryStore } from "./reservations/history";
import type { ResumeJob } from "./reservations/reservation-row";
import type { JobStore } from "./reservations/store";
import { createSubscriptionReader } from "./accounts/subscription";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  isProviderOn,
  providerChoice,
  type ProviderSettings,
  type ResumeSettings,
  type UsageSource,
} from "../shared/settings";
import { cliFor, hasAccountSettings } from "./accounts/provider-config";
import { createGatewayTrust } from "./accounts/gateway-trust";
import type { CodexConfigReader } from "./accounts/codex-route";
import { readOpenedRoute } from "./accounts/opened-route";
import {
  PLAIN_SELECTION,
  UNCLASSIFIED_SELECTION,
  UNREAD_ROUTE,
  UNREAD_SELECTION,
} from "./session/session-launch";
import { unknownCheck } from "./accounts/quota";
import { isConnectionClosed, throwIfConnectionClosed } from "./paseo/connection";
import { isSubagent } from "./paseo/subagent";
import {
  createSessionFreshness,
  type AtWrite,
  type Observation,
} from "./session/session-freshness";
import { createReservationLists } from "./reservations/reservation-lists";

const SCAN_WINDOW_MS = 12 * 3_600_000;

type SeenStop = LiveStopOpportunity["stop"];

type StopOrigin =
  | { kind: "live"; offer: LiveStopOpportunity }
  | { kind: "scan"; session: Observation; baseline: string | null };

type Admitted = LivePermit | (Pick<LivePermit, "guard" | "baseline"> & { readonly seen: null });

const itemsOf = (entries: readonly AgentTimelineEntry[]): AgentTimelineItem[] =>
  entries.map((entry) => entry.item);

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

function endsLimitedTurnAsCompleted(source: UsageSource): boolean {
  switch (source) {
    case "claude":
    case "antigravity":
      return true;
    case "codex":
    case "opencode":
      return false;
  }
}

export function createResumer(options: {
  store: JobStore;
  history?: HistoryStore;
  now?: () => Date;
  random?: () => number;
  readSettings?: () => Promise<ProviderSettings | null>;
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  readSubscription?: SubscriptionReader;
  readCodexConfig?: CodexConfigReader;
}) {
  const history: HistoryStore = options.history ?? { list: async () => [], append: async () => {} };
  const now = options.now ?? (() => new Date());
  const readHostSettings = (): Promise<ProviderSettings | null> =>
    options.readSettings?.() ?? Promise.resolve(DEFAULT_PROVIDER_SETTINGS);
  const trust = createGatewayTrust(readHostSettings);
  const readSettings = (): Promise<ProviderSettings | null> => trust.read();
  const readResumeSettings = async (): Promise<ResumeSettings | null> => {
    try {
      return await (options.readResumeSettings?.() ?? DEFAULT_RESUME_SETTINGS);
    } catch {
      return null;
    }
  };
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  const random = options.random ?? Math.random;
  const rows = createStoredReservations({ store: options.store, history, random, now });
  let attached: Paseo | null = null;
  let settingsVersion = 0;
  const settingsGuard = (): AtWrite => {
    const version = settingsVersion;
    return () => version === settingsVersion;
  };
  const settingsRetirement = createSettingsRetirement({
    rows,
    readSettings: async () => {
      const current = settingsGuard();
      return { settings: await readSettings(), current };
    },
    overloadRetry,
    currentPaseo: () => attached,
  });
  let ticking = false;
  const sessions = createSessionFreshness(options.store.conflicts, rows.reroute);
  const readAccount = options.readSubscription ?? createSubscriptionReader();
  const readSubscription: SubscriptionReader = async (request) => {
    try {
      return await readAccount(request);
    } catch (error) {
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };

  /**
   * Must observe the settings at once, without reading anything first: a send in progress asks for the trust right
   * before sending and could otherwise miss the change.
   */
  function providerSettingsChanged(settings: ProviderSettings | null): void {
    settingsVersion += 1;
    trust.observe(settings);
  }

  const delivery = createReservationDelivery({
    rows,
    sessions,
    trust,
    settingsGuard,
    readResumeSettings,
    readSubscription,
  });
  const liveTurns = createLiveTurns({
    rows,
    sessions,
    now,
    overloadRetry,
    consider: considerLiveStop,
  });
  const lists = createReservationLists({ rows, history });

  function sessionClosed(agentId: string): void {
    sessions.closed(agentId);
  }

  /**
   * Only the fields read here are named, so that the request type can grow across Paseo versions. `request.env` holds
   * only the session's own variables, so the route a Claude or Codex session gets from its provider must be read
   * separately.
   */
  function rememberSession(
    request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & {
      reason?: PluginSessionOpenRequest["reason"];
      cwd?: string;
      labels?: PluginSessionOpenRequest["labels"] | null;
    },
    paseo?: Pick<Paseo, "configuration"> & Partial<Pick<Paseo, "providers">>,
  ): Promise<void> {
    const readConfig = async () => {
      const { cwd } = request;
      if (request.purpose !== "interactive" || isSubagent(request)) return undefined;
      // A refresh is compared with what the saved reservation says about its session, so `recall` must run first. While
      // the reservations cannot be read, nothing shows that the refresh agrees, so the refresh must count as failed.
      if (request.reason === "refresh" && sessions.awaitsSaved(request.agentId)) await recall();
      if (!paseo || cwd === undefined) return undefined;
      const { config } = await paseo.configuration();
      return {
        config,
        cli: cliFor(config, request.provider) ?? undefined,
        request: { ...request, cwd },
        paseo,
      };
    };
    const reading = readConfig();
    // A route that cannot be read must be saved as `UNREAD_ROUTE`, not left out: without a route the check of a Codex
    // session finds no contradiction to any trusted gateway.
    return sessions.opened(
      request,
      readOpenedRoute(reading, readSettings, options.readCodexConfig).catch(async () => {
        const found = await reading.catch(() => undefined);
        return {
          cli: found?.cli,
          route: UNREAD_ROUTE,
          selection: !found?.cli
            ? UNCLASSIFIED_SELECTION
            : hasAccountSettings(found.config, request.provider, found.cli)
              ? UNREAD_SELECTION
              : PLAIN_SELECTION,
        };
      }),
    );
  }

  async function resumableSource(
    paseo: Paseo,
    provider: string,
    settings: ProviderSettings,
  ): Promise<UsageSource | null | undefined> {
    if (!isProviderOn(provider, settings)) return undefined;
    return cliFor((await paseo.configuration()).config, provider);
  }

  function onTurnStarted(agent: { id: string; provider: string }, paseo: Paseo): Promise<void> {
    const start = async () => {
      const row = (await rows.list()).find((job) => job.agentId === agent.id) ?? null;
      if (!row || row.state !== "pending") return;
      const { agent: loaded } = await paseo.agent(agent.id);
      const action = turnAction(row, loaded, "started", agent.provider);
      if (action.cancel) await retireNewer(agent.id, row, loaded?.lastUserMessageAt ?? null);
    };
    return start().catch((error) => {
      if (isConnectionClosed(error))
        return log(`turn start of ${agent.id} stopped: the daemon connection closed`);
      throw error;
    });
  }

  /**
   * The account check takes seconds, so `admitStop` must read the agent again right before the reservation is written
   * or removed: an agent archived, deleted or switched to another provider meanwhile must get neither.
   */
  async function schedule(
    paseo: Paseo,
    agent: PaseoAgent,
    source: UsageSource,
    seen: SeenStop,
    origin: StopOrigin,
  ): Promise<void> {
    const { resetAt: stated, at: observedAt, overload } = seen;
    const observation = origin.kind === "live" ? origin.offer.session : origin.session;
    const admitStop = async (): Promise<Admitted | null> => {
      if (origin.kind === "live") return origin.offer.admit();
      const latest = await paseo.agent(agent.id);
      const guard = observation.admit(seen.provider, latest, "allow");
      return guard && { guard, seen: null, baseline: origin.baseline };
    };
    observation.bindFirst(agent);
    if (isSubagent(agent) || agent.provider !== seen.provider) return;
    if (overload && !(await overloadRetry())) return;
    // `ready` must finish first: after a restart it tells `sessions` the routes of the saved reservations and drops a
    // continue the restart cut off, whose `sending` row would make a scan skip this agent.
    await ready();
    const found = await rows.beforePlan(
      agent.id,
      origin.kind === "scan" ? { provider: seen.provider, baseline: origin.baseline } : undefined,
    );
    if (!found) return;
    const previous = found.previous;
    // No credentials may be read for a session that was closed or replaced meanwhile, which is why this is checked here
    // and again after `settledRoute`: `admitStop` would discard the result of the account check anyway.
    if (!observation.against(agent)()) return;
    // A scan knows only the CLI configured now, so it must not be noted until `beforePlan` has shown that the stop
    // still needs a reservation: a CLI switched since the stop could put the session in conflict.
    if (origin.kind === "scan") await observation.stopped(seen.provider, source);
    const session = await observation.settledRoute(seen.provider, previous, source);
    if (!observation.against(agent)()) return;
    // Only a live stop seen in its own session shows which gateway it happened on. A stop found by a scan may come from
    // an earlier session.
    const purpose = {
      for: "planning" as const,
      observed: origin.kind === "live" && observation.saw(seen.provider),
    };
    const at = now();
    const read = await trust.read(seen.provider);
    // Without the settings a trusted gateway would look like API billing, and its reservation would be canceled.
    if (!read) return;
    const { settings } = read;
    // A notice with a reset time, or an overload, already decides when to continue. The check then only has to identify
    // the account, so `mode` must be `identity`.
    const check = await readSubscription({
      paseo,
      agent,
      source,
      at,
      mode: stated || overload ? "identity" : "usage",
      ...forGatewayCheck(read, session, purpose),
    });
    // The provider was switched to another CLI during the check, so nothing may be planned: the reservation would name
    // the old CLI, and delivery cancels a reservation whose CLI the provider no longer runs. For a live stop the new
    // CLI is noted, because nothing shows any more which of the two the session runs.
    if (check.cliChanged) {
      if (origin.kind === "live") await observation.stopped(seen.provider, check.cliChanged.to);
      return;
    }
    if (check.auth === "api") {
      // Only the reservation may be removed here, not what `sessions` knows: the session stays open, and its next stop
      // must be judged by the same route.
      const admitted = await admitStop();
      if (!admitted) return;
      const request: Exclude<Retire, { kind: "turnSent" }> = admitted.seen
        ? { kind: "api", provider: seen.provider, seen: admitted.seen }
        : { kind: "api", provider: seen.provider };
      await rows.retire(
        agent.id,
        request,
        { ...API_ROUTE, title: titleOf(agent) },
        () => admitted.guard() && read.unchanged(),
      );
      return;
    }
    if (!isProviderOn(agent.provider, settings)) return;
    const background = await paseo.isBackground(agent);
    if (background && !settings.resumeBackground) return;
    if (overload && !(await overloadRetry())) return;
    const admitted = await admitStop();
    if (!admitted) return;
    // The route must be taken again, not from `session`: the opening may have been read since the check, and after a
    // restart the reservation is the only record of that route.
    const { launch } = observation.route(seen.provider, previous);
    const evidence = evidenceAtStop(check, purpose, launch, subscriptionModel(agent));
    // The plan must be decided inside the write: the write can wait for the job file, and trust removed meanwhile must
    // still prevent the reservation. After a change of the gateway's trust, the usage read before it must not set the
    // due time.
    const plan = (): Plan | null => {
      const allowed = read.useForRow(check, { cli: source, gatewayUrl: evidence.fresh.gatewayUrl });
      if (allowed === "none") return null;
      return stated
        ? { kind: "reset", resetAt: stated }
        : planFor(allowed === "current" ? check : { auth: check.auth, status: "unknown" }, at);
    };
    const stop = {
      id: randomUUID(),
      agentId: agent.id,
      provider: seen.provider,
      plan,
      at: overload ? observedAt : at,
      baseline: admitted.baseline,
      stoppedAt: observedAt.toISOString(),
      cli: source,
      evidence,
      background,
      manual: providerChoice(seen.provider, settings) === "manual",
    };
    const written = await rows.plan(
      stop,
      overload ? "overload" : "limit",
      admitted.seen ? { kind: "turn", seen: admitted.seen } : { kind: "scan" },
      admitted.guard,
      titleOf(agent),
    );
    if (written) await settingsRetirement.afterPlan(written, written.id === stop.id);
  }

  async function considerLiveStop(paseo: Paseo, offer: LiveStopOpportunity): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const source = await resumableSource(paseo, offer.agent.provider, settings);
    if (source === undefined) return;
    // The stop must be noted before `schedule` reads anything, also when `source` is null and nothing is planned: a
    // continue being sent at this moment must see a stop that contradicts its route.
    if (offer.agent.provider === offer.stop.provider)
      void offer.session.stopped(offer.stop.provider, source);
    if (!source) return;
    await schedule(paseo, offer.agent, source, offer.stop, { kind: "live", offer });
  }

  async function retireNewer(
    agentId: string,
    row: ResumeJob | null,
    marker: string | null,
  ): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE);
  }

  /** The timeline of a closed agent must not be read: on Paseo 0.18 and earlier that loads the agent again. */
  async function scan(paseo: Paseo): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const { config } = await paseo.configuration();
    const { entries } = await paseo.scanCandidates();
    const since = now().getTime() - SCAN_WINDOW_MS;
    for (const { agent } of entries) {
      if (isSubagent(agent)) continue;
      const observation = sessions.begin(agent.id);
      const baseline = agent.lastUserMessageAt ?? null;
      const source = isProviderOn(agent.provider, settings) ? cliFor(config, agent.provider) : null;
      if (!source || agent.archivedAt) continue;
      if (Date.parse(agent.updatedAt) < since) continue;
      // Paseo also moves a closed agent's `updatedAt` when the agent is renamed, labeled or marked read, so an old
      // error would look recent. Only the time of the last prompt shows whether the failed turn is.
      if (agent.status === "closed" && !(Date.parse(agent.lastUserMessageAt ?? "") >= since))
        continue;
      if (
        agent.activeTurn ||
        agent.pendingPermissions.length > 0 ||
        agent.attentionReason === "permission"
      )
        continue;
      if (!settings.resumeBackground && (await paseo.isBackground(agent))) continue;
      // The stop's time must be `updatedAt`, which Paseo moves when a turn ends, not the current time: delivery cancels
      // for a prompt recorded after the stop's time, and could otherwise miss one recorded between the two.
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      if (agent.status !== "idle" && agent.lastError) {
        stop = detectLimitStop(
          latestPromptEvidence({ kind: "failed", error: { message: agent.lastError } }),
          observedAt,
        );
      } else if (agent.status !== "closed" && endsLimitedTurnAsCompleted(source)) {
        stop = detectLimitStop(
          latestPromptEvidence({ kind: "completed" }, itemsOf(await paseo.tail(agent.id))),
          observedAt,
        );
      }
      if (stop)
        await schedule(
          paseo,
          agent,
          source,
          { provider: agent.provider, resetAt: stop.resetAt, at: observedAt, overload: false },
          { kind: "scan", session: observation, baseline },
        );
    }
  }

  async function forget(agentId: string): Promise<void> {
    const forgotten = sessions.forgotten(agentId);
    await rows.retire(agentId, { kind: "archived" }, canceled("archived", "agent was archived"));
    await forgotten;
  }

  async function resumeNow(
    paseo: CallerPaseo,
    agentId: string,
    pin: Required<Pin>,
  ): Promise<ResumeNowResult> {
    await ready();
    const find = (entries: ResumeJob[]) =>
      entries.find((entry) => entry.agentId === agentId) ?? null;
    // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require the account and retain only withWrite.
    const job = paseo.account
      ? await paseo.account.withWrite<ResumeJob | null>(agentId, async (accept) => {
          const current = find(await rows.list());
          accept(() => current);
        })
      : find(await rows.list());
    const state = pinned(job, pin);
    if (!job || state !== "pending") return { result: state === "pending" ? "changed" : state };
    log(`resume now requested for ${agentId}`);
    return delivery.attempt(job, paseo, now(), "manual", paseo.providerVerification);
  }

  async function tick(): Promise<void> {
    const paseo = attached;
    if (!paseo || ticking) return;
    ticking = true;
    void sessions.saveAgain();
    void rows.rerouteAgain();
    try {
      await ready();
      const at = now();
      for (const job of await rows.list()) {
        if (job.state !== "pending" || Date.parse(job.dueAt) > at.getTime()) continue;
        try {
          await delivery.attempt(job, paseo, at, "auto");
        } catch (error) {
          // Without a connection the agents of the other reservations cannot be read either, so the tick ends. A
          // reservation that is still pending and due is checked again by a later tick; one that was already claimed is
          // not sent again.
          if (isConnectionClosed(error))
            return log("due checks stopped: the daemon connection closed");
          console.error(
            `[usage-auto-resume] resume check failed for ${job.agentId}`,
            String(error),
          );
        }
      }
    } finally {
      ticking = false;
    }
  }

  function step(name: string, run: () => Promise<void>): Promise<void> {
    return run().catch((error) => {
      // The daemon can stop during a step, which is expected, so a closed connection must not be logged as an error.
      if (isConnectionClosed(error)) log(`${name} stopped: the daemon connection closed`);
      else console.error(`[usage-auto-resume] ${name} failed`, String(error));
    });
  }

  function attach(paseo: Paseo): Promise<void> {
    const first = attached === null;
    attached = paseo;
    if (!first) return Promise.resolve();
    return recover()
      .then(() => step("provider clean-up", settingsRetirement.reconcileProviders))
      .then(() => step("overload clean-up", settingsRetirement.reconcileOverload))
      .then(() => step("startup scan", () => scan(paseo)))
      .then(() => step("due checks", tick));
  }

  function scanIfAttached(): Promise<void> {
    const paseo = attached;
    if (!paseo) return Promise.resolve();
    return recover().then(() => step("rescan", () => scan(paseo)));
  }

  function untilDone<T>(run: () => Promise<T>): () => Promise<T> {
    let running: Promise<T> | null = null;
    return () =>
      (running ??= run().catch((error) => {
        running = null;
        throw error;
      }));
  }

  // Every saved reservation must be passed to `sessions.recalled`, not only the `sending` ones: after a restart the
  // reservations are the only record of the routes of sessions that are still open.
  const recall = untilDone(async () => {
    const jobs = await rows.list();
    for (const job of jobs) sessions.recalled(job);
    return jobs.filter((job) => job.state === "sending");
  });

  const dropFailed = (error: unknown) =>
    console.error("[usage-auto-resume] could not drop interrupted continues", String(error));
  /**
   * Rows still stored as `sending` at the start must be dropped, not sent again: their continues may already have been
   * delivered. This must run before any new claim, which would look cut off as well, and before a scan, which skips an
   * agent with a `sending` row.
   */
  const ready = untilDone(async () => {
    for (const job of await recall()) {
      await rows
        .retire(
          job.agentId,
          { kind: "interrupted", id: job.id, claimId: job.claimId },
          { outcome: "interrupted" },
        )
        .catch(dropFailed);
    }
  });

  const recover = (): Promise<void> => ready().catch(dropFailed);

  return {
    rememberSession,
    sessionClosed,
    attach,
    onTurnEnded: liveTurns.ended,
    onTurnStarted,
    forget,
    tick,
    recover,
    scan,
    scanIfAttached,
    ...lists,
    setEnabled: rows.setEnabled,
    dismiss: rows.dismiss,
    setAllEnabled: rows.setAllEnabled,
    reschedule: rows.reschedule,
    setNote: rows.setNote,
    resumeNow,
    providerSettingsChanged,
    reconcileProviders: settingsRetirement.reconcileProviders,
    reconcileOverload: settingsRetirement.reconcileOverload,
  };
}

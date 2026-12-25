import type { SubscriptionReader } from "./accounts/account-request";
import type { Paseo } from "./paseo/paseo";
import { subscriptionModel, titleOf, type AgentTimelineEntry, type AgentTimelineItem, type PaseoAgent } from "./paseo/paseo-types";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { API_ROUTE, canceled, NEW_MESSAGE, turnAction } from "./reservations/decisions";
import { pinned, planFor, scanWaits, type Pin, type Plan, type Retire } from "./reservations/reservation";
import { createReservationDelivery } from "./reservations/reservation-delivery";
import { createSettingsRetirement } from "./reservations/settings-retirement";
import { createStoredReservations } from "./reservations/stored-reservations";
import { createLiveTurns, type LivePermit, type LiveStopOpportunity } from "./stops/turn-observation";
import { detectLimitStop } from "./stops/limit";
import { latestPromptEvidence } from "./stops/timeline";
import type { ResumeNowResult } from "../shared/rpc";
import type { HistoryStore } from "./reservations/history";
import type { ResumeJob } from "./reservations/reservation-row";
import type { JobStore } from "./reservations/store";
import { createSubscriptionReader } from "./accounts/subscription";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../shared/settings";
import { cliFor } from "./accounts/provider-config";
import { createGatewayTrust } from "./accounts/gateway-trust";
import type { CodexConfigReader } from "./accounts/codex-route";
import { readOpenedRoute } from "./accounts/opened-route";
import { routeUrl, UNREAD_ROUTE } from "./session/session-launch";
import { onGateway, unknownCheck } from "./accounts/quota";
import { isConnectionClosed, throwIfConnectionClosed } from "./paseo/connection";
import { isSubagent } from "./paseo/subagent";
import { createSessionFreshness, type Observation } from "./session/session-freshness";
import { createReservationLists } from "./reservations/reservation-lists";

const SCAN_WINDOW_MS = 12 * 3_600_000;

type SeenStop = LiveStopOpportunity["stop"];

/** `baseline` is the message time the agent was listed with, before any other read. */
type StopOrigin =
  | { kind: "live"; offer: LiveStopOpportunity }
  | { kind: "scan"; session: Observation; baseline: string | null };

/** A live offer's permit, or the scan's own admission, which saw no turn. */
type Admitted = LivePermit | (Pick<LivePermit, "guard" | "baseline" | "confirmed"> & { readonly seen: null });

const itemsOf = (entries: readonly AgentTimelineEntry[]): AgentTimelineItem[] => entries.map((entry) => entry.item);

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
  /** Null means unreadable settings. */
  readSettings?: () => Promise<ProviderSettings | null>;
  /** Null means unreadable settings. */
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  readSubscription?: SubscriptionReader;
  readCodexConfig?: CodexConfigReader;
}) {
  const history: HistoryStore = options.history ?? { list: async () => [], append: async () => {} };
  const now = options.now ?? (() => new Date());
  const readHostSettings = (): Promise<ProviderSettings | null> => options.readSettings?.() ?? Promise.resolve(DEFAULT_PROVIDER_SETTINGS);
  const trust = createGatewayTrust(readHostSettings);
  const readSettings = (): Promise<ProviderSettings | null> => trust.read();
  const readResumeSettings = async (): Promise<ResumeSettings | null> => {
    try { return await (options.readResumeSettings?.() ?? DEFAULT_RESUME_SETTINGS); }
    catch { return null; }
  };
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  const random = options.random ?? Math.random;
  const rows = createStoredReservations({ store: options.store, history, random, now });
  let attached: Paseo | null = null;
  const settingsRetirement = createSettingsRetirement({ rows, readSettings, overloadRetry, currentPaseo: () => attached });
  let ticking = false;
  const sessions = createSessionFreshness(options.store.conflicts, rows.reroute);
  const readAccount = options.readSubscription ?? createSubscriptionReader();
  const readSubscription: SubscriptionReader = async (request) => {
    try { return await readAccount(request); }
    catch (error) {
      // An unreadable account is that check's fallback; a closed connection says nothing about it.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };

  /** At once, so a send in progress sees the change. */
  function providerSettingsChanged(settings: ProviderSettings | null): void {
    trust.observe(settings);
  }

  const delivery = createReservationDelivery({ rows, sessions, trust, readResumeSettings, readSubscription });
  const liveTurns = createLiveTurns({ rows, sessions, now, overloadRetry, consider: considerLiveStop });
  const lists = createReservationLists({ rows, history });

  function sessionClosed(agentId: string): void {
    sessions.closed(agentId);
  }

  /**
   * Only the fields read here, so the request type can grow across Paseo versions. It has only the session's own
   * variables, so the route a Claude or Codex session gets from its provider is read as it opens. The session counts as
   * opened at once; the promise settles once that is read and saving what it changed was attempted.
   */
  function rememberSession(
    request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { reason?: PluginSessionOpenRequest["reason"]; cwd?: string; labels?: PluginSessionOpenRequest["labels"] | null },
    paseo?: Pick<Paseo, "configuration">,
  ): Promise<void> {
    const readConfig = async () => {
      const { cwd } = request;
      if (request.purpose !== "interactive" || isSubagent(request)) return undefined;
      // A refresh is judged against what a reservation saved of its session, recalled first. While
      // that cannot be read, nothing shows that the refresh agrees, so it counts as a failed one.
      if (request.reason === "refresh" && sessions.awaitsSaved(request.agentId)) await recall();
      if (!paseo || cwd === undefined) return undefined;
      const { config } = await paseo.configuration();
      return { config, cli: cliFor(config, request.provider) ?? undefined, request: { ...request, cwd } };
    };
    const reading = readConfig();
    // An unread route leaves the session unproven, so a gateway stop in it is not bound.
    return sessions.opened(request, readOpenedRoute(reading, readSettings, options.readCodexConfig).catch(() => UNREAD_ROUTE), reading.then((read) => read?.cli, () => undefined));
  }

  /** The CLI behind a provider, null when it names no supported one, or undefined, unread, when it is turned off. */
  async function resumableSource(paseo: Paseo, provider: string, settings: ProviderSettings): Promise<UsageSource | null | undefined> {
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
      if (isConnectionClosed(error)) return log(`turn start of ${agent.id} stopped: the daemon connection closed`);
      throw error;
    });
  }

  /**
   * A stop belongs to the provider it happened on, so one of a provider the agent has left changes nothing. The account
   * check takes seconds, so the agent is read again just before either write (the plan, or the cleanup for API
   * billing), which an agent archived, deleted or switched meanwhile does not get.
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
    observation.bindFirst(agent);
    // Only a parent agent's stops are resumed; a subagent's reservation is never planned.
    if (isSubagent(agent) || agent.provider !== seen.provider) return;
    if (overload && !(await overloadRetry())) return;
    // A stop right after a restart waits for what was saved about its session.
    await ready();
    const previous = (await rows.list()).find((job) => job.agentId === agent.id);
    // A missed stop is planned unless a reservation is still waiting or being sent; after a sent
    // continue it counts as one more.
    // A pending row of a provider the agent has left does not wait: `replan` replaces it.
    if (origin.kind === "scan" && scanWaits(previous, seen.provider)) return;
    // The session may have closed or been replaced while the stop was being observed; never read
    // credentials for a route that no longer matches this observation. A live turn's proven finish
    // is still settled by the turn itself.
    if (!observation.against(agent)()) return;
    // A live stop's CLI was noted as it was read. A scan reads the CLI only as it is now, so it
    // counts once the stop is known to be missed.
    if (origin.kind === "scan") await observation.stopped(seen.provider, source);
    const session = await observation.settledRoute(seen.provider, previous, source);
    if (!observation.against(agent)()) return;
    // A gateway's route is known only for a stop seen in the session it happened in, not one a scan finds.
    const observed = origin.kind === "live" && observation.saw(seen.provider);
    const at = now();
    const read = await trust.read(seen.provider);
    // Without the settings a trusted gateway looks like API billing, which would cancel its reservation.
    if (!read) return;
    const { settings } = read;
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await readSubscription({
      paseo, agent, source, at, session, mode: stated || overload ? "identity" : "usage", trustedGateways: settings.trustedGateways,
      gatewayContext: { for: "planning", observed, holds: () => read.unchanged() && session.holds() },
    });
    // The stop belongs to the CLI it happened on, which the provider no longer runs, so nothing is
    // planned; a live stop read under two CLIs leaves in doubt which one its session runs.
    if (check.cliChanged) {
      if (origin.kind === "live") await observation.stopped(seen.provider, check.cliChanged.to);
      return;
    }
    if (check.auth === "api") {
      // Only this provider's reservation still waiting is canceled; a continue already sent was
      // reported. The session stays open, so its capture stays too: its next stop must find the
      // same route. A turn event acts only on the row it saw for both its pending row and sent record.
      const admitted = await admitStop(paseo, agent, source, seen, origin, observation);
      if (!admitted) return;
      const request: Exclude<Retire, { kind: "turnSent" }> = admitted.seen
        ? { kind: "api", provider: seen.provider, seen: admitted.seen }
        : { kind: "api", provider: seen.provider };
      await rows.retire(agent.id, request, { ...API_ROUTE, title: titleOf(agent) }, () => admitted.guard() && read.unchanged());
      return;
    }
    if (!isProviderOn(agent.provider, settings)) return;
    const background = await paseo.isBackground(agent);
    if (background && !settings.resumeBackground) return;
    if (overload && !(await overloadRetry())) return;
    const admitted = await admitStop(paseo, agent, source, seen, origin, observation);
    if (!admitted) return;
    const resetAt = admitted.confirmed ? admitted.confirmed.resetAt : stated;
    if (stated && !resetAt) return;
    const bound = !onGateway(check) || observed;
    // Its opening may have been read since the check, and a restart needs what it said.
    const { launch } = observation.route(seen.provider, previous);
    // A verified gateway is the one the session opened on.
    const gatewayUrl = bound && onGateway(check) && check.identity ? routeUrl(launch?.route) : undefined;
    // Decided as the row is written, since trust can still change while that waits. Trust that changed since the check
    // leaves only a stop on a gateway known to be still trusted, without the usage read before the change; its delivery
    // reads usage again.
    const plan = (): Plan | null => {
      const allowed = read.use(check, { cli: source, gatewayUrl });
      if (allowed === "none") return null;
      return resetAt ? { kind: "reset", resetAt } : planFor(allowed === "current" ? check : { auth: check.auth, status: "unknown" }, at);
    };
    const stop = {
      id: randomUUID(),
      agentId: agent.id, provider: seen.provider, plan, at: overload ? observedAt : at, baseline: admitted.baseline,
      stoppedAt: observedAt.toISOString(), cli: source, identity: bound ? check.identity : undefined, gateway: onGateway(check),
      gatewayUrl, model: subscriptionModel(agent), launch, background,
    };
    const written = await rows.plan(
      stop,
      overload ? "overload" : "limit",
      admitted.seen ? { kind: "turn", seen: admitted.seen } : { kind: "scan" },
      admitted.guard,
      titleOf(agent),
    );
    if (written) await settingsRetirement.afterPlan(written);
  }

  /** Final admission just before a write: the live offer's permit, or one scan agent read. */
  async function admitStop(
    paseo: Paseo,
    agent: PaseoAgent,
    source: UsageSource,
    seen: SeenStop,
    origin: StopOrigin,
    observation: Observation,
  ): Promise<Admitted | null> {
    if (origin.kind === "live") return origin.offer.admit(source);
    const read = await paseo.agent(agent.id);
    const guard = observation.admit(seen.provider, read, "allow");
    if (!guard) return null;
    return { guard, seen: null, baseline: origin.baseline };
  }

  async function considerLiveStop(paseo: Paseo, offer: LiveStopOpportunity): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const source = await resumableSource(paseo, offer.agent.provider, settings);
    if (source === undefined) return;
    // Noted before anything else is read, so a send in progress sees at once a stop that contradicts
    // its route. A provider that names no supported CLI can contradict it too, though nothing is planned.
    if (offer.agent.provider === offer.stop.provider) void offer.session.stopped(offer.stop.provider, source);
    if (!source) return;
    await schedule(paseo, offer.agent, source, offer.stop, { kind: "live", offer });
  }

  async function retireNewer(agentId: string, row: ResumeJob | null, marker: string | null): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE);
  }

  /**
   * Finds limit stops whose `turn_ended` this plugin never saw. A closed agent's timeline is not read: that would load
   * the agent again on Paseo 0.18 and earlier.
   */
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
      // Paseo moves a closed agent's updatedAt for more than its turns, so its error is recent only if the failed
      // turn's prompt is.
      if (agent.status === "closed" && !(Date.parse(agent.lastUserMessageAt ?? "") >= since)) continue;
      if (agent.activeTurn || agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") continue;
      if (!settings.resumeBackground && (await paseo.isBackground(agent))) continue;
      // Paseo moves updatedAt when a turn ends, so a prompt recorded after it is a new message.
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      if (agent.status !== "idle" && agent.lastError) {
        stop = detectLimitStop(latestPromptEvidence({ kind: "failed", error: { message: agent.lastError } }), observedAt);
      } else if (agent.status !== "closed" && endsLimitedTurnAsCompleted(source)) {
        stop = detectLimitStop(latestPromptEvidence({ kind: "completed" }, itemsOf(await paseo.tail(agent.id))), observedAt);
      }
      if (stop) await schedule(paseo, agent, source, { provider: agent.provider, resetAt: stop.resetAt, at: observedAt, overload: false }, { kind: "scan", session: observation, baseline });
    }
  }

  async function forget(agentId: string): Promise<void> {
    const forgotten = sessions.forgotten(agentId);
    await rows.retire(agentId, { kind: "archived" }, canceled("archived", "agent was archived"));
    await forgotten;
  }

  async function resumeNow(paseo: Paseo, agentId: string, pin: Required<Pin>): Promise<ResumeNowResult> {
    await ready();
    const job = (await rows.list()).find((entry) => entry.agentId === agentId) ?? null;
    const state = pinned(job, pin);
    if (!job || state !== "pending") return { result: state === "pending" ? "changed" : state };
    log(`resume now requested for ${agentId}`);
    return delivery.attempt(job, paseo, now(), "manual");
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
          // The rest of this tick can read nothing either; the reservation stays as it was and
          // the next tick after a reconnect tries again.
          if (isConnectionClosed(error)) return log("due checks stopped: the daemon connection closed");
          console.error(`[usage-auto-resume] resume check failed for ${job.agentId}`, String(error));
        }
      }
    } finally {
      ticking = false;
    }
  }

  function step(name: string, run: () => Promise<void>): Promise<void> {
    return run().catch((error) => {
      // The daemon stopping mid-step is expected; only a real failure is an error.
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
    return () => running ??= run().catch((error) => {
      running = null;
      throw error;
    });
  }

  /**
   * Hands each job's evidence to its session, so it outlives the job in one that stays open. Resolves with the sends
   * that first read found cut off.
   */
  const recall = untilDone(async () => {
    const jobs = await rows.list();
    for (const job of jobs) sessions.recalled(job);
    return jobs.filter((job) => job.state === "sending");
  });

  const dropFailed = (error: unknown) => console.error("[usage-auto-resume] could not drop interrupted continues", String(error));
  /**
   * Drops the continues cut off by the last stop, which may already have been delivered. Nothing is claimed before it,
   * so every send that first read found is a cut-off one. Rejects while the jobs cannot be read. Scans need it too: a
   * send still stored as `sending` would hide a missed stop.
   */
  const ready = untilDone(async () => {
    for (const job of await recall()) {
      await rows.retire(job.agentId, { kind: "interrupted", id: job.id, claimId: job.claimId }, { outcome: "interrupted" }).catch(dropFailed);
    }
  });

  /** `ready` for a start or a hook, which goes on without it: whatever needs it tries again. */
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
    setAllEnabled: rows.setAllEnabled,
    reschedule: rows.reschedule,
    setNote: rows.setNote,
    resumeNow,
    providerSettingsChanged,
    reconcileProviders: settingsRetirement.reconcileProviders,
    reconcileOverload: settingsRetirement.reconcileOverload,
  };
}

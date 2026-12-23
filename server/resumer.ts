import { subscriptionModel, titleOf, type AgentTimelineEntry, type AgentTimelineItem, type PaseoAgent, type ResumerApi } from "./paseo-types";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { API_ROUTE, canceled, NEW_MESSAGE, turnAction } from "./decisions";
import { pinned, scanWaits, type Pin, type Plan, type Retire } from "./reservation";
import { createReservationDelivery } from "./reservation-delivery";
import { createSettingsRetirement } from "./settings-retirement";
import { createStoredReservations } from "./stored-reservations";
import { createLiveTurns, type LivePermit, type LiveStopOpportunity } from "./turn-observation";
import { detectLimitStop } from "./limit";
import { latestPromptEvidence } from "./timeline";
import type { ResumeNowResult } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { JobStore, ResumeJob } from "./store";
import { createSubscriptionReader, type SubscriptionReader } from "./subscription";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type TrustedGateways, type UsageSource } from "../shared/settings";
import { cliFor } from "./provider-config";
import { createTrustRevisions } from "./gateway-trust";
import { readCodexConfig } from "./codex-usage";
import type { GatewayContext } from "./native-check";
import { openedClaudeRoute, openedCodexRoute, type CodexConfigReader } from "./trusted-gateway";
import { routeUrl, UNREAD_ROUTE } from "./session-launch";
import { onGateway, planFor, unknownCheck } from "./quota";
import { readBackground } from "./background";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import { isSubagent } from "./subagent";
import { agentOrNull, paseoResumeReads } from "./resume-reads";
import { createSessionFreshness, type Observation, type SessionRoute } from "./session-freshness";
import { createReservationLists } from "./reservation-lists";

export type { ResumerApi } from "./paseo-types";

/** Startup scan looks at agents active this recently; older stops are left to the user. */
const SCAN_WINDOW_MS = 12 * 3_600_000;

/** A stop at a limit or an overload as the plugin saw it: on which provider, its stated reset, and when. */
type SeenStop = LiveStopOpportunity["stop"];

/** Where a stop came from. A scan brings the message time its agent was listed with, before any other read. */
type StopOrigin =
  | { kind: "live"; offer: LiveStopOpportunity }
  | { kind: "scan"; session: Observation; baseline: string | null };

/** A live offer's permit, or the scan's own admission, which saw no turn. */
type Admitted = LivePermit | (Pick<LivePermit, "guard" | "baseline" | "confirmed"> & { readonly seen: null });

const itemsOf = (entries: readonly AgentTimelineEntry[]): AgentTimelineItem[] => entries.map((entry) => entry.item);

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

/** A CLI that returns true reports a limit as the last answer of a turn that completed, so an idle agent's timeline has to be read. */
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

/**
 * Detects usage-limit stops, keeps one durable resume job per agent, and continues the same
 * agent once its limit resets. Paseo hands plugins an API only inside hooks and RPCs, so the
 * tick waits until a hook has attached it.
 */
export function createResumer(options: {
  store: JobStore;
  /** Where final results are recorded; without one nothing is kept. */
  history?: HistoryStore;
  now?: () => Date;
  random?: () => number;
  /** Null means unreadable settings: wait instead of enabling the public defaults. */
  readSettings?: () => Promise<ProviderSettings | null>;
  /**
   * Null means unreadable settings. A continue still goes with the built-in prompt; overload
   * retries are neither made nor canceled until the Labs switch can be read.
   */
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  readSubscription?: SubscriptionReader;
  /** Reads a Codex provider's configuration as its session opens; the default starts its app-server. */
  readCodexConfig?: CodexConfigReader;
}) {
  const history: HistoryStore = options.history ?? { list: async () => [], append: async () => {} };
  const now = options.now ?? (() => new Date());
  const trust = createTrustRevisions();
  const readHostSettings = (): Promise<ProviderSettings | null> => options.readSettings?.() ?? Promise.resolve(DEFAULT_PROVIDER_SETTINGS);
  /** The settings with the trust they were read with, for whatever a gateway's trust decides. */
  const observeSettings = () => trust.read(readHostSettings);
  const readSettings = async (): Promise<ProviderSettings | null> => (await observeSettings())?.settings ?? null;
  const readResumeSettings = async (): Promise<ResumeSettings | null> => {
    try { return await (options.readResumeSettings?.() ?? DEFAULT_RESUME_SETTINGS); }
    catch { return null; }
  };
  /** The Labs overload switch; null while it cannot be read. */
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  const random = options.random ?? Math.random;
  const rows = createStoredReservations({ store: options.store, history, random, now });
  let paseo: ResumerApi | null = null;
  const settingsRetirement = createSettingsRetirement({ rows, readSettings, overloadRetry, currentApi: () => paseo });
  let ticking = false;
  const sessions = createSessionFreshness(options.store.conflicts, rows.reroute);
  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (api: ResumerApi, agent: PaseoAgent, source: UsageSource, at: Date, { launch, tokens, uncertain }: SessionRoute, mode?: "identity" | "usage", trustedGateways?: TrustedGateways, gatewayContext?: GatewayContext) => {
    try { return await readSubscription(api, agent, source, at, uncertain ? { ...(launch ?? { env: {}, authEnv: {} }), uncertain } : launch, mode, tokens, trustedGateways, gatewayContext); }
    catch (error) {
      // An unreadable account is that check's fallback; a closed connection says nothing about it.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };

  /** Takes the provider settings as Paseo reports a change, at once, so a send in progress sees it. */
  function providerSettingsChanged(settings: ProviderSettings | null): void {
    trust.observe(settings);
  }

  /** Whether Paseo treats the agent as background; a workspace read failure is logged once. */
  const unreadableWorkspaces = new Set<string>();
  function isBackground(api: ResumerApi, agent: Pick<PaseoAgent, "id" | "background" | "workspaceId">): Promise<boolean> {
    return readBackground(api, agent, (workspaceId, error) => {
      if (unreadableWorkspaces.has(workspaceId)) return;
      unreadableWorkspaces.add(workspaceId);
      console.error(`[usage-auto-resume] could not read workspace ${workspaceId}; using the agent's own background flag`, String(error));
    });
  }

  const delivery = createReservationDelivery({ rows, sessions, trust, readSettings: readHostSettings, readResumeSettings, inspect, isBackground });
  const liveTurns = createLiveTurns({ rows, sessions, now, overloadRetry, consider: considerLiveStop });
  const lists = createReservationLists({ rows, history, isBackground });

  function sessionClosed(agentId: string): void {
    sessions.closed(agentId);
  }

  /**
   * Only the fields read here, so the request type can grow across Paseo versions. The request has
   * only the session's own variables, so the route a Claude or Codex session gets from its provider
   * is read as it opens. The session counts as opened at once; the promise settles once that is read
   * and saving what it changed was attempted.
   */
  function rememberSession(
    request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { reason?: PluginSessionOpenRequest["reason"]; cwd?: string; labels?: PluginSessionOpenRequest["labels"] | null },
    api?: Pick<ResumerApi, "config">,
  ): Promise<void> {
    const readConfig = async () => {
      const { cwd } = request;
      if (request.purpose !== "interactive" || isSubagent(request)) return undefined;
      // A refresh is judged against what a reservation saved of its session, recalled first. While
      // that cannot be read, nothing shows that the refresh agrees, so it counts as a failed one.
      if (request.reason === "refresh" && sessions.awaitsSaved(request.agentId)) await recall();
      if (!api || cwd === undefined) return undefined;
      const { config } = await api.config.get();
      return { config, cli: cliFor(config, request.provider) ?? undefined, opening: { ...request, cwd } };
    };
    const reading = readConfig();
    const readRoute = async () => {
      const read = await reading;
      if (!read) return undefined;
      const { config, cli, opening } = read;
      // A provider that names no CLI yet can name one by the stop, so its route was not read.
      if (!cli) return UNREAD_ROUTE;
      if (cli !== "codex") return openedClaudeRoute(config, opening);
      const settings = await readSettings();
      // Unreadable trust is not a provider that trusts no gateway.
      return settings ? openedCodexRoute(config, opening, settings.trustedGateways, options.readCodexConfig ?? readCodexConfig) : UNREAD_ROUTE;
    };
    // An unread route leaves the session unproven, so a gateway stop in it is not bound.
    return sessions.opened(request, readRoute().catch(() => UNREAD_ROUTE), reading.then((read) => read?.cli, () => undefined));
  }

  /** The CLI behind a provider, null when it names no supported one, or undefined, unread, when it is turned off. */
  async function resumableSource(api: ResumerApi, provider: string, settings: ProviderSettings): Promise<UsageSource | null | undefined> {
    if (!isProviderOn(provider, settings)) return undefined;
    return cliFor((await api.config.get()).config, provider);
  }

  function onTurnStarted(agent: { id: string; provider: string }, api: ResumerApi): Promise<void> {
    const start = async () => {
      const row = (await rows.list()).find((job) => job.agentId === agent.id) ?? null;
      if (!row || row.state !== "pending") return;
      const loaded = agentOrNull(await paseoResumeReads(api).agent(agent.id));
      const action = turnAction(row, loaded, "started", agent.provider);
      if (action.cancel) await retireNewer(agent.id, row, loaded?.lastUserMessageAt ?? null);
    };
    return start().catch((error) => {
      if (isConnectionClosed(error)) return log(`turn start of ${agent.id} stopped: the daemon connection closed`);
      throw error;
    });
  }

  /**
   * Plans a reservation for a stop seen on `agent`. A stop belongs to the provider it happened on:
   * after Paseo 0.19 switches the agent to another provider, that provider has not stopped, so the
   * stop changes nothing. The account check takes seconds, so the agent is read again just before
   * either write the stop makes (the plan, or the cleanup for API billing), which an agent archived,
   * deleted or switched meanwhile does not get.
   */
  async function schedule(
    api: ResumerApi,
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
    const read = await observeSettings();
    // Without the settings a trusted gateway looks like API billing, which would cancel its reservation.
    if (!read) return;
    const { settings } = read;
    const trustKept = () => read.trustHolds(seen.provider);
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await inspect(api, agent, source, at, session, stated || overload ? "identity" : "usage", settings.trustedGateways,
      { for: "planning", observed, holds: () => trustKept() && session.holds() });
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
      const admitted = await admitStop(api, agent, source, seen, origin, observation);
      if (!admitted) return;
      const request: Exclude<Retire, { kind: "turnSent" }> = admitted.seen
        ? { kind: "api", provider: seen.provider, seen: admitted.seen }
        : { kind: "api", provider: seen.provider };
      await rows.retire(agent.id, request, { ...API_ROUTE, title: titleOf(agent) }, () => admitted.guard() && trustKept());
      return;
    }
    if (!isProviderOn(agent.provider, settings)) return;
    // A background agent is resumed only when the user turns that on.
    const background = await isBackground(api, agent);
    if (background && !settings.resumeBackground) return;
    if (overload && !(await overloadRetry())) return;
    const admitted = await admitStop(api, agent, source, seen, origin, observation);
    if (!admitted) return;
    const resetAt = admitted.confirmed ? admitted.confirmed.resetAt : stated;
    if (stated && !resetAt) return;
    const bound = !onGateway(check) || observed;
    // Its opening may have been read since the check, and a restart needs what it said.
    const { launch } = observation.route(seen.provider, previous);
    // A verified gateway is the one the session opened on.
    const gatewayUrl = bound && onGateway(check) && check.identity ? routeUrl(launch?.route) : undefined;
    // Decided as the row is written, since trust can still change while that waits. Trust that changed
    // since the check leaves only a stop on a gateway known to be still trusted, without the usage
    // read before the change; its delivery reads that again.
    const plan = (): Plan | null => {
      const kept = !onGateway(check) || trustKept();
      if (!kept && (!gatewayUrl || trust.removed({ provider: seen.provider, cli: source, gatewayUrl }))) return null;
      return resetAt ? { kind: "reset", resetAt } : planFor(kept ? check : { auth: check.auth, status: "unknown" }, at);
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
    api: ResumerApi,
    agent: PaseoAgent,
    source: UsageSource,
    seen: SeenStop,
    origin: StopOrigin,
    observation: Observation,
  ): Promise<Admitted | null> {
    if (origin.kind === "live") return origin.offer.admit(source);
    const read = await paseoResumeReads(api).agent(agent.id);
    const guard = observation.admit(seen.provider, read, "allow");
    if (!guard) return null;
    return { guard, seen: null, baseline: origin.baseline };
  }

  /** Sends a stop to the scheduler for a live turn after reading the provider settings and CLI. */
  async function considerLiveStop(api: ResumerApi, offer: LiveStopOpportunity): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const source = await resumableSource(api, offer.agent.provider, settings);
    if (source === undefined) return;
    // Noted before anything else is read, so a send in progress sees at once a stop that contradicts
    // its route. A provider that names no supported CLI can contradict it too, though nothing is planned.
    if (offer.agent.provider === offer.stop.provider) void offer.session.stopped(offer.stop.provider, source);
    if (!source) return;
    await schedule(api, offer.agent, source, offer.stop, { kind: "live", offer });
  }

  /** A pending row seen by this event is retired for a marker newer than its stored baseline, once. */
  async function retireNewer(agentId: string, row: ResumeJob | null, marker: string | null): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE);
  }

  /**
   * Finds agents that a limit stopped while this plugin was not running (before install, or
   * during a reload), whose turn_ended was therefore never seen. Codex failures leave the
   * agent in `error` with the notice as `lastError`; Claude, and Antigravity over ACP (Paseo
   * 0.17), end idle with a closing notice. An agent whose runtime Paseo released since is `closed`
   * and keeps that error until its next turn, so it is judged by the error alone: its timeline is
   * not read, which would load the agent again on Paseo 0.18 and earlier. Its stop is counted from
   * updatedAt, which is the stop or a later change to the closed agent, never earlier.
   */
  async function scan(api: ResumerApi): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const { config } = await api.config.get();
    // Visibility does not opt an agent out of recovery, so background work is scanned too.
    const filter = { statuses: ["idle", "error", "closed"] satisfies PaseoAgent["status"][], includeBackground: true };
    const query: NonNullable<Parameters<ResumerApi["agents"]["list"]>[0]> = {
      filter,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    };
    const { entries } = await api.agents.list(query);
    const since = now().getTime() - SCAN_WINDOW_MS;
    for (const { agent } of entries) {
      // A subagent is the parent's to resume, so it is skipped before any workspace or timeline read.
      if (isSubagent(agent)) continue;
      const observation = sessions.begin(agent.id);
      const baseline = agent.lastUserMessageAt ?? null;
      const source = isProviderOn(agent.provider, settings) ? cliFor(config, agent.provider) : null;
      if (!source || agent.archivedAt) continue;
      if (Date.parse(agent.updatedAt) < since) continue;
      // Paseo also moves a closed agent's updatedAt when it is marked read, renamed, labelled or restored,
      // so its error is recent only if the prompt of the turn that failed is.
      if (agent.status === "closed" && !(Date.parse(agent.lastUserMessageAt ?? "") >= since)) continue;
      if (agent.activeTurn || agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") continue;
      // Read the workspace only for agents that could be scheduled; it is not needed to filter.
      if (!settings.resumeBackground && (await isBackground(api, agent))) continue;
      // Paseo moves updatedAt when a turn ends, so a prompt recorded after it is a new message.
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      if (agent.status !== "idle" && agent.lastError) {
        stop = detectLimitStop(latestPromptEvidence({ kind: "failed", error: { message: agent.lastError } }), observedAt);
      } else if (agent.status !== "closed" && endsLimitedTurnAsCompleted(source)) {
        stop = detectLimitStop(latestPromptEvidence({ kind: "completed" }, itemsOf(await paseoResumeReads(api).tail(agent.id))), observedAt);
      }
      if (stop) await schedule(api, agent, source, { provider: agent.provider, resetAt: stop.resetAt, at: observedAt, overload: false }, { kind: "scan", session: observation, baseline });
    }
  }

  /** An archived agent's reservation goes with it; a continue already sent is cleared quietly. */
  async function forget(agentId: string): Promise<void> {
    const forgotten = sessions.forgotten(agentId);
    await rows.retire(agentId, { kind: "archived" }, canceled("archived", "agent was archived"));
    await forgotten;
  }

  /** Sends the continue now if the agent and its usage allow it, for the reservation and time the screen showed. */
  async function resumeNow(api: ResumerApi, agentId: string, pin: Required<Pin>): Promise<ResumeNowResult> {
    await ready();
    const job = (await rows.list()).find((entry) => entry.agentId === agentId) ?? null;
    const state = pinned(job, pin);
    if (!job || state !== "pending") return { result: state === "pending" ? "changed" : state };
    log(`resume now requested for ${agentId}`);
    return delivery.attempt(job, api, now(), "manual");
  }

  async function tick(): Promise<void> {
    const api = paseo;
    if (!api || ticking) return;
    ticking = true;
    void sessions.saveAgain();
    void rows.rerouteAgain();
    try {
      await ready();
      const at = now();
      for (const job of await rows.list()) {
        if (job.state !== "pending" || Date.parse(job.dueAt) > at.getTime()) continue;
        try {
          await delivery.attempt(job, api, at, "auto");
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

  /** One failed step is logged and the next one still runs. */
  function step(name: string, run: () => Promise<void>): Promise<void> {
    return run().catch((error) => {
      // The daemon stopping mid-step is expected; only a real failure is an error.
      if (isConnectionClosed(error)) log(`${name} stopped: the daemon connection closed`);
      else console.error(`[usage-auto-resume] ${name} failed`, String(error));
    });
  }

  /** Called from every hook; the first one after a start recovers cut-off sends, scans for missed stops and runs due jobs. */
  function attach(api: ResumerApi): Promise<void> {
    const first = paseo === null;
    paseo = api;
    if (!first) return Promise.resolve();
    return recover()
      .then(() => step("provider clean-up", settingsRetirement.reconcileProviders))
      .then(() => step("overload clean-up", settingsRetirement.reconcileOverload))
      .then(() => step("startup scan", () => scan(api)))
      .then(() => step("due checks", tick));
  }

  /**
   * A setting that widens what is scanned (the background switch) looks for missed stops at once,
   * when the API is attached; otherwise the next attach's scan covers it.
   */
  function scanIfAttached(): Promise<void> {
    const api = paseo;
    if (!api) return Promise.resolve();
    return recover().then(() => step("rescan", () => scan(api)));
  }

  /** Shares one run among its callers until it succeeded, and keeps that; after a failure the next caller runs it again. */
  function untilDone<T>(run: () => Promise<T>): () => Promise<T> {
    let running: Promise<T> | null = null;
    return () => running ??= run().catch((error) => {
      running = null;
      throw error;
    });
  }

  /**
   * Reads what was saved before this start and hands each job's evidence to its session, so it
   * outlives the job in one that stays open. Resolves with the sends that first read found cut off.
   */
  const recall = untilDone(async () => {
    const jobs = await rows.list();
    for (const job of jobs) sessions.recalled(job);
    return jobs.filter((job) => job.state === "sending");
  });

  const dropFailed = (error: unknown) => console.error("[usage-auto-resume] could not drop interrupted continues", String(error));
  /**
   * Resolves once the saved jobs were recalled and the continues cut off by the last stop, which may
   * already have been delivered, were dropped. Nothing is claimed before it, so the sends that first
   * read found are all cut-off ones, and none of this start is ever dropped. Rejects while the jobs
   * cannot be read. Scans need it too: a send still stored as `sending` would hide a missed stop.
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

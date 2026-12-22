import { subscriptionModel, type AgentTimelineEntry, type AgentTimelineItem, type PaseoAgent, type ResumerApi } from "./paseo-types";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { API_ROUTE, backgroundOff, canceled, NEW_MESSAGE, providerOff, turnAction } from "./decisions";
import { pinned, scanWaits, type Pin, type Plan, type Retire } from "./reservation";
import { createReservationDelivery } from "./reservation-delivery";
import { createStoredReservations } from "./stored-reservations";
import { createLiveTurns, type LivePermit, type LiveStopOpportunity } from "./turn-observation";
import { detectLimitStop } from "./limit";
import type { HistoryRow, ResumeNowResult, ScheduledJob } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { JobStore, ResumeJob } from "./store";
import { createSubscriptionReader, type SubscriptionReader } from "./subscription";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../shared/settings";
import { cliFor, providerLabels } from "./providers";
import { planFor, unknownCheck } from "./quota";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { readBackground } from "./background";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import { isSubagent } from "./subagent";
import { agentOrNull, agentOrThrow, paseoResumeReads } from "./resume-reads";
import { createSessionFreshness, type Observation } from "./session-freshness";

export type { ResumerApi } from "./paseo-types";

/** Kept for callers that compare against the built-in prompt; sends go through `continuePrompt`. */
export const CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPT;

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

const titleOf = (agent: Pick<PaseoAgent, "title">): string | null => agent.title?.trim() || null;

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
}) {
  const history: HistoryStore = options.history ?? { list: async () => [], append: async () => {} };
  const now = options.now ?? (() => new Date());
  const readSettings = options.readSettings ?? (async () => DEFAULT_PROVIDER_SETTINGS);
  const readResumeSettings = async (): Promise<ResumeSettings | null> => {
    try { return await (options.readResumeSettings?.() ?? DEFAULT_RESUME_SETTINGS); }
    catch { return null; }
  };
  /** The Labs overload switch; null while it cannot be read. */
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  const random = options.random ?? Math.random;
  const rows = createStoredReservations({ store: options.store, history, random, now });
  let paseo: ResumerApi | null = null;
  let ticking = false;
  const sessions = createSessionFreshness();
  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (api: ResumerApi, agent: PaseoAgent, source: UsageSource, at: Date, { launch, tokens }: ReturnType<Observation["route"]>, mode?: "identity" | "usage") => {
    try { return await readSubscription(api, agent, source, at, launch, mode, tokens); }
    catch (error) {
      // An unreadable account is that check's fallback; a closed connection says nothing about it.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };

  /** Whether Paseo treats the agent as background; a workspace read failure is logged once. */
  const unreadableWorkspaces = new Set<string>();
  function isBackground(api: ResumerApi, agent: Pick<PaseoAgent, "id" | "background" | "workspaceId">): Promise<boolean> {
    return readBackground(api, agent, (workspaceId, error) => {
      if (unreadableWorkspaces.has(workspaceId)) return;
      unreadableWorkspaces.add(workspaceId);
      console.error(`[usage-auto-resume] could not read workspace ${workspaceId}; using the agent's own background flag`, String(error));
    });
  }

  const delivery = createReservationDelivery({ rows, sessions, readSettings, readResumeSettings, inspect, isBackground });
  const liveTurns = createLiveTurns({ rows, sessions, now, overloadRetry, consider: considerLiveStop });

  function sessionClosed(agentId: string): void {
    sessions.closed(agentId);
  }

  // Only the fields read here, so the request type can grow across Paseo versions.
  function rememberSession(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { labels?: PluginSessionOpenRequest["labels"] | null }): void {
    sessions.opened(request);
  }

  /** The CLI behind a provider that is turned on, or null when its agents are not resumed. */
  async function resumableSource(api: ResumerApi, provider: string, settings: ProviderSettings): Promise<UsageSource | null> {
    if (!isProviderOn(provider, settings)) return null;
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
    const previous = (await rows.list()).find((job) => job.agentId === agent.id);
    // A missed stop is planned unless a reservation is still waiting or being sent; after a sent
    // continue it counts as one more.
    // A pending row of a provider the agent has left does not wait: `replan` replaces it.
    if (origin.kind === "scan" && scanWaits(previous, seen.provider)) return;
    // The session may have closed or been replaced while the stop was being observed; never read
    // credentials for a route that no longer matches this observation. A live turn's proven finish
    // is still settled by the turn itself.
    if (!observation.against(agent)()) return;
    const session = observation.route(seen.provider, previous);
    const { launch } = session;
    const at = now();
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await inspect(api, agent, source, at, session, stated || overload ? "identity" : "usage");
    if (check.auth === "api") {
      // Only this provider's reservation still waiting is canceled; a continue already sent was
      // reported. The session stays open, so its capture stays too: its next stop must find the
      // same route. A turn event acts only on the row it saw for both its pending row and sent record.
      const admitted = await admitStop(api, agent, source, seen, origin, observation);
      if (!admitted) return;
      const request: Exclude<Retire, { kind: "turnSent" }> = admitted.seen
        ? { kind: "api", provider: seen.provider, seen: admitted.seen }
        : { kind: "api", provider: seen.provider };
      await rows.retire(agent.id, request, { ...API_ROUTE, title: titleOf(agent) }, admitted.guard);
      return;
    }
    const settings = await readSettings();
    if (!settings || !isProviderOn(agent.provider, settings)) return;
    // A background agent is resumed only when the user turns that on.
    const background = await isBackground(api, agent);
    if (background && !settings.resumeBackground) return;
    if (overload && !(await overloadRetry())) return;
    const admitted = await admitStop(api, agent, source, seen, origin, observation);
    if (!admitted) return;
    const resetAt = admitted.confirmed ? admitted.confirmed.resetAt : stated;
    if (stated && !resetAt) return;
    const plan: Plan = resetAt ? { kind: "reset", resetAt } : planFor(check, at);
    const stop = {
      id: randomUUID(),
      agentId: agent.id, provider: seen.provider, plan, at: overload ? observedAt : at, baseline: admitted.baseline,
      stoppedAt: observedAt.toISOString(), identity: check.identity, model: subscriptionModel(agent), launch, background,
    };
    const written = await rows.plan(
      stop,
      overload ? "overload" : "limit",
      admitted.seen ? { kind: "turn", seen: admitted.seen } : { kind: "scan" },
      admitted.guard,
      titleOf(agent),
    );
    if (written) await retireIfSwitchedOff(written);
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
    const source = settings && (await resumableSource(api, offer.agent.provider, settings));
    if (!source) return;
    await schedule(api, offer.agent, source, offer.stop, { kind: "live", offer });
  }

  /** A pending row seen by this event is retired for a marker newer than its stored baseline, once. */
  async function retireNewer(agentId: string, row: ResumeJob | null, marker: string | null): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE);
  }

  /**
   * The switches were read before the write, and turning one off sweeps only the reservations
   * stored when it runs. Reading them again after the write closes that gap for both switches: a
   * sweep that ran first is seen here as the switch being off, and one that runs later finds the
   * row. The row stored now decides, as in the sweeps, so one planned again or a switch turned
   * back on meanwhile is left alone. Unreadable settings retire nothing.
   */
  async function retireIfSwitchedOff(job: ResumeJob): Promise<void> {
    const settings = await readSettings();
    if (settings && !isProviderOn(job.provider, settings)) {
      if (await rows.retire(job.agentId, { kind: "providerOff", settings, id: job.id }, providerOff(job.provider))) return;
    }
    if (settings && !settings.resumeBackground) {
      if (await rows.retire(job.agentId, { kind: "backgroundOff", id: job.id }, backgroundOff())) return;
    }
    if ((await overloadRetry()) === false) {
      await rows.retire(job.agentId, { kind: "overloadOff", id: job.id }, canceled("overload_off", "overload retry turned off"));
    }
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
        stop = detectLimitStop({ kind: "failed", error: { message: agent.lastError } }, [], observedAt);
      } else if (agent.status !== "closed" && (source === "claude" || source === "antigravity")) {
        stop = detectLimitStop({ kind: "completed" }, itemsOf(await paseoResumeReads(api).tail(agent.id)), observedAt);
      }
      if (stop) await schedule(api, agent, source, { provider: agent.provider, resetAt: stop.resetAt, at: observedAt, overload: false }, { kind: "scan", session: observation, baseline });
    }
  }

  /** An archived agent's reservation goes with it; a continue already sent is cleared quietly. */
  async function forget(agentId: string): Promise<void> {
    sessions.forgotten(agentId);
    await rows.retire(agentId, { kind: "archived" }, canceled("archived", "agent was archived"));
  }

  /** Sends the continue now if the agent and its usage allow it, for the reservation and time the screen showed. */
  async function resumeNow(api: ResumerApi, agentId: string, pin: Required<Pin>): Promise<ResumeNowResult> {
    const job = (await rows.list()).find((entry) => entry.agentId === agentId) ?? null;
    const state = pinned(job, pin);
    if (!job || state !== "pending") return { result: state === "pending" ? "changed" : state };
    log(`resume now requested for ${agentId}`);
    return delivery.attempt(job, api, now(), "manual");
  }

  /**
   * Turning a provider off also retires the reservations it already has: it concerns the agent,
   * so whatever pending reservation is stored when the write happens goes, moved or not. That
   * pass reads no agent, so a disconnect or refresh failure cannot keep a disabled provider's
   * rows alive. The background switch retires a row only after the live agent confirms it is not
   * a subagent, and re-reads the switch before the write: a live subagent, an agent that cannot
   * be read, or an unattached API is left for delivery to cancel with the right reason.
   */
  async function reconcileProviders(): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const jobs = await rows.list();
    // Pass 1: disabled providers, with no agent lookups, so nothing about an agent can block it.
    for (const job of jobs) {
      if (job.state !== "pending" || isProviderOn(job.provider, settings)) continue;
      // The row stored when the write happens decides, so a reservation turned on again meanwhile stays.
      await rows.retire(job.agentId, { kind: "providerOff", settings }, providerOff(job.provider));
    }
    // Pass 2: the background switch, only once an agent can be read and it is off.
    if (settings.resumeBackground || !paseo) return;
    for (const job of jobs) {
      if (job.state !== "pending" || !isProviderOn(job.provider, settings) || job.background !== true) continue;
      let agent: PaseoAgent | null;
      try {
        agent = agentOrThrow(await paseoResumeReads(paseo).agent(job.agentId));
      } catch (error) {
        // The rest of this pass can read nothing either; leaving the row is safer than guessing.
        if (isConnectionClosed(error)) return log("provider reconciliation stopped: the daemon connection closed");
        continue;
      }
      // A live subagent is delivery's to cancel, and an unreadable one says nothing about it.
      if (agent && isSubagent(agent)) continue;
      // The switch may have been turned back on while the agent was read, and a row may have been
      // replaced meanwhile: only the reservation checked above is retired.
      const latest = await readSettings();
      if (!latest || latest.resumeBackground) return;
      await rows.retire(job.agentId, { kind: "backgroundOff", settings: latest, id: job.id }, backgroundOff());
    }
  }

  /** Labs off retires pending capacity retries; enabling never restores them, and unreadable settings keep them. */
  async function reconcileOverload(): Promise<void> {
    if ((await overloadRetry()) !== false) return;
    for (const job of await rows.list()) {
      if (job.kind !== "overload" || job.state !== "pending") continue;
      await rows.retire(job.agentId, { kind: "overloadOff" }, canceled("overload_off", "overload retry turned off"));
    }
  }

  async function tick(): Promise<void> {
    const api = paseo;
    if (!api || ticking) return;
    ticking = true;
    try {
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

  /** Called from every hook; the first one after a start scans for missed stops and runs due jobs. */
  function attach(api: ResumerApi): Promise<void> {
    const first = paseo === null;
    paseo = api;
    if (!first) return Promise.resolve();
    return reconcileProviders().then(reconcileOverload).then(() => scan(api))
      .catch((error) => {
        // The daemon stopping mid-scan is expected; only a real failure is an error.
        if (isConnectionClosed(error)) log("startup scan stopped: the daemon connection closed");
        else console.error("[usage-auto-resume] startup scan failed", String(error));
      })
      .then(tick);
  }

  /**
   * A setting that widens what is scanned (the background switch) looks for missed stops at once,
   * when the API is attached; otherwise the next attach's scan covers it.
   */
  function scanIfAttached(): Promise<void> {
    const api = paseo;
    if (!api) return Promise.resolve();
    return scan(api).catch((error) => {
      if (isConnectionClosed(error)) return log("rescan stopped: the daemon connection closed");
      console.error("[usage-auto-resume] scan after enabling background agents failed", String(error));
    });
  }

  /** A job left mid-send by a crash may already have been delivered, so it is dropped. */
  async function recover(): Promise<void> {
    for (const job of await rows.list()) {
      if (job.state !== "sending") continue;
      await rows.retire(job.agentId, { kind: "interrupted" }, { outcome: "interrupted" });
    }
  }

  /** Jobs still ahead, with the agent's title and project for display. */
  async function listScheduled(api: ResumerApi): Promise<ScheduledJob[]> {
    const jobs = (await rows.list()).filter((job) => job.state === "pending" || job.state === "sending");
    const labels = providerLabels(api);
    const [scheduled] = await Promise.all([
      Promise.all(
        jobs.map(async (job): Promise<ScheduledJob> => {
          // A disappeared agent only loses its title and project; a closed connection would make
          // every row look gone, so the RPC fails instead.
          const loaded = await api.agents
            .ref(job.agentId)
            .refresh()
            .catch((error) => {
              throwIfConnectionClosed(error);
              return null;
            });
          const label = (await labels).get(job.provider);
          return {
            ...(job.kind ? { kind: job.kind } : {}),
            id: job.id,
            agentId: job.agentId,
            provider: job.provider,
            ...(label ? { providerLabel: label } : {}),
            workspaceId: loaded?.agent.workspaceId ?? null,
            title: loaded ? titleOf(loaded.agent) : null,
            projectName: loaded?.project?.projectName ?? null,
            workspaceName: loaded?.project?.workspaceName ?? null,
            resetAt: job.resetAt,
            dueAt: job.dueAt,
            enabled: job.enabled,
            sending: job.state === "sending",
            waiting: job.waiting,
            note: job.note,
            // The stored flag is authoritative; a row written before it existed reads the agent.
            background: job.background ?? (loaded ? await isBackground(api, loaded.agent) : false),
          };
        }),
      ),
      // Joined even when no row above needs a name, so a closed connection fails this request
      // instead of rejecting with nobody listening.
      labels,
    ]);
    return scheduled.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  /** Recent results, newest first, named and placed by the live agent when it still exists. */
  async function listHistory(api: ResumerApi): Promise<HistoryRow[]> {
    const entries = await history.list();
    const labels = providerLabels(api);
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [pairs, labelOf] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const loaded = await api.agents.ref(id).refresh().catch((error) => {
          throwIfConnectionClosed(error);
          return null;
        });
        return [id, loaded ? { agent: loaded.agent, background: await isBackground(api, loaded.agent) } : null] as const;
      })),
      // Joined beside the agent reads, so either failure reaches the caller as this request's.
      labels,
    ]);
    const agents = new Map(pairs);
    return entries.map((entry) => {
      const live = agents.get(entry.agentId);
      const agent = live?.agent;
      const label = labelOf.get(entry.provider);
      return {
        ...entry,
        ...(label ? { providerLabel: label } : {}),
        title: (agent && titleOf(agent)) || entry.title,
        workspaceId: agent?.workspaceId ?? null,
        archived: !!agent?.archivedAt,
        background: live?.background ?? false,
      };
    });
  }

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
    listScheduled,
    listHistory,
    setEnabled: rows.setEnabled,
    setAllEnabled: rows.setAllEnabled,
    reschedule: rows.reschedule,
    setNote: rows.setNote,
    resumeNow,
    reconcileProviders,
    reconcileOverload,
  };
}

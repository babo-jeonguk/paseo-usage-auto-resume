import type { UsageSource } from "../../shared/settings";
import { agrees, gatewayRoute, routed, type LaunchContext, type LaunchTokens, type RouteReading } from "./session-launch";

// What is known of one session of an agent, from a real opening or a forget until the next, and how
// each event changes it. Pure: `session-freshness` keeps one state per session, feeds it the events
// and runs the effects. An event that completes late still goes to the session it began in.

/** The launch of an open or a refresh, or the one a reservation saved. */
interface Launched {
  readonly provider: string;
  readonly launch: LaunchContext;
  readonly tokens: LaunchTokens | undefined;
}

export interface SessionState {
  /** It began with an opening or a forget seen here, so nothing saved before counts for it. */
  readonly started: boolean;
  /** The conflicts saved before this start were read for it. */
  readonly restored: boolean;
  readonly latest: Launched | null;
  /**
   * The only proof of the route: what the session opened on. `seen` is false when only a refresh or
   * a reservation told of it, and such an opening never makes a gateway eligible.
   */
  readonly opening: { readonly provider: string; readonly launch: LaunchContext; readonly seen: boolean; readonly reading: boolean } | null;
  /**
   * The CLI refreshes and stops found each provider running, null when a stop found no supported
   * one. It reveals conflicts and proves nothing.
   */
  readonly observed: ReadonlyMap<string, UsageSource | null>;
  /** Refreshes read before the opening was, still to be compared with it. */
  readonly waiting: readonly Refreshed[];
  /** Readings not in yet. */
  readonly pending: number;
  /** Two pieces of evidence disagreed, so which route the session runs on stays unknown until the next one. */
  readonly conflict: boolean;
}

interface Refreshed { readonly launch: LaunchContext; readonly read: RouteReading }

export type SessionEvent =
  /** A real opening; `reading` when its route is still being read. */
  | ({ kind: "opened"; reading: boolean } & Launched)
  | { kind: "openingRead"; read: RouteReading | null }
  /** A refresh can fail and leave the session it was for running. */
  | ({ kind: "refreshed"; reading: boolean } & Launched)
  | { kind: "refreshRead"; provider: string; launch: LaunchContext; read: RouteReading | null }
  /** The provider's CLI as read for a live stop, or a missed one; null when it no longer names one. */
  | { kind: "stopped"; provider: string; cli: UsageSource | null }
  /** What a reservation saved before this start. */
  | { kind: "recalled"; provider: string; launch: LaunchContext | undefined; cli: UsageSource | undefined }
  /** Whether a conflict was saved before this start. */
  | { kind: "restored"; conflict: boolean }
  | { kind: "forgotten" };

/** What to save after an event, in order. */
export type SessionEffect =
  | { kind: "clearConflict" }
  | { kind: "markConflict"; provider: string }
  | { kind: "saveRoute"; provider: string; launch: LaunchContext };

export const unknownSession: SessionState = {
  started: false, restored: false, latest: null, opening: null, observed: new Map(), waiting: [], pending: 0, conflict: false,
};

/** Notes a provider's CLI, or that it names none; one that differs from what was known is a conflict. */
function observe(state: SessionState, provider: string, cli: UsageSource | null): SessionState {
  const noted = state.observed.get(provider);
  const known = noted === undefined && state.opening?.provider === provider ? state.opening.launch.cli : noted;
  return { ...state, observed: new Map(state.observed).set(provider, cli), conflict: state.conflict || (known !== undefined && known !== cli) };
}

/** The opening against all it can be compared with now, whichever became known last. */
function compared(state: SessionState): SessionState {
  const { opening } = state;
  if (!opening || opening.reading) return state;
  const cli = state.observed.get(opening.provider);
  const disagrees = (cli !== undefined && opening.launch.cli !== undefined && cli !== opening.launch.cli) ||
    state.waiting.some(({ launch, read }) => !agrees(opening.launch, launch, read));
  return { ...state, waiting: [], conflict: state.conflict || disagrees };
}

function next(state: SessionState, event: SessionEvent): SessionState {
  switch (event.kind) {
    case "opened": {
      const { provider, launch, tokens, reading } = event;
      return {
        ...unknownSession, started: true, latest: { provider, launch, tokens },
        opening: { provider, launch, seen: true, reading }, pending: reading ? 1 : 0,
      };
    }
    case "forgotten":
      return { ...unknownSession, started: true };
    case "openingRead": {
      const { opening } = state;
      if (!opening) return state;
      const { route, cli } = event.read ?? {};
      const launch = { ...(route ? routed(opening.launch, route) : opening.launch), ...(cli ? { cli } : {}) };
      return { ...state, pending: state.pending - 1, opening: { ...opening, launch, reading: false } };
    }
    case "refreshed": {
      const { provider, launch, tokens, reading } = event;
      // A session of another provider may still be the one running.
      const others = [state.latest?.provider, state.opening?.provider, ...state.observed.keys()];
      return {
        ...state, latest: { provider, launch, tokens }, opening: state.opening ?? { provider, launch, seen: false, reading: false },
        pending: state.pending + (reading ? 1 : 0), conflict: state.conflict || others.some((other) => other !== undefined && other !== provider),
      };
    }
    case "refreshRead": {
      const { provider, launch, read } = event;
      const settled = { ...state, pending: state.pending - 1 };
      if (!read) return { ...settled, conflict: true };
      const noted = read.cli ? observe(settled, provider, read.cli) : settled;
      return { ...noted, waiting: [...noted.waiting, { launch, read }] };
    }
    case "stopped":
      // One on a provider the session did not open on means an opening was missed, not a conflict.
      return observe(state, event.provider, event.cli);
    case "recalled": {
      const { provider, launch, cli } = event;
      const proof = launch && (gatewayRoute(launch.route) || launch.cli) ? launch : undefined;
      if (state.started || !(proof || cli)) return state;
      const refreshedElsewhere = state.latest !== null && state.latest.provider !== provider;
      const noted = cli && !launch?.cli ? observe(state, provider, cli) : state;
      return {
        ...noted, conflict: noted.conflict || refreshedElsewhere,
        ...(proof ? {
          latest: state.latest ?? { provider, launch: proof, tokens: undefined },
          opening: { provider, launch: proof, seen: false, reading: false },
        } : {}),
      };
    }
    case "restored":
      return state.started ? state : { ...state, restored: true, conflict: state.conflict || event.conflict };
  }
}

/** The one place a session's state changes: the state after an event, and what must be saved for it. */
export function transition(before: SessionState, event: SessionEvent): { state: SessionState; effects: SessionEffect[] } {
  const state = compared(next(before, event));
  const effects: SessionEffect[] = [];
  if (event.kind === "opened" || event.kind === "forgotten") effects.push({ kind: "clearConflict" });
  // A restored conflict is in the file already.
  else if (state.conflict && !before.conflict && event.kind !== "restored") {
    const provider = "provider" in event ? event.provider : state.opening!.provider;
    effects.push({ kind: "markConflict", provider });
  }
  if (event.kind === "openingRead" && state.opening) {
    effects.push({ kind: "saveRoute", provider: state.opening.provider, launch: state.opening.launch });
  }
  return { state, effects };
}

/** Whether routes are verified for a CLI at all; the others have no gateway to confuse with a login. */
export const verifiesRoute = (source: UsageSource): boolean => source === "claude" || source === "codex";

/**
 * Whether nothing leaves in doubt that the session runs `source` on the route `launch` tells of.
 * Every permission to send rests on this, read again at the moment it is used.
 */
export function certain(state: SessionState, provider: string, launch: LaunchContext | undefined, source: UsageSource): boolean {
  if (!verifiesRoute(source)) return true;
  const cli = launch?.cli ?? state.observed.get(provider);
  return !state.conflict && state.pending === 0 && (state.started || state.restored) && (cli === undefined || cli === source);
}

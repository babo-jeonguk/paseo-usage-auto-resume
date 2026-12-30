import type { UsageSource } from "../../shared/settings";
import {
  agrees,
  gatewayRoute,
  isAddedSelection,
  routed,
  type LaunchContext,
  type LaunchTokens,
  type RouteReading,
} from "./session-launch";

interface Launched {
  readonly provider: string;
  readonly launch: LaunchContext;
  readonly tokens: LaunchTokens | undefined;
}

export interface SessionState {
  readonly started: boolean;
  readonly restored: boolean;
  readonly latest: Launched | null;
  readonly opening: {
    readonly provider: string;
    readonly launch: LaunchContext;
    readonly seen: boolean;
    readonly reading: boolean;
  } | null;
  readonly observed: ReadonlyMap<string, UsageSource | null>;
  readonly waiting: readonly Refreshed[];
  readonly pending: number;
  readonly conflict: boolean;
}

interface Refreshed {
  readonly launch: LaunchContext;
  readonly read: RouteReading;
}

export type SessionEvent =
  | ({ kind: "opened"; reading: boolean } & Launched)
  | { kind: "openingRead"; read: RouteReading }
  /** A refresh must not count as a new opening: Paseo can fail to refresh and leave the old session running. */
  | ({ kind: "refreshed"; reading: boolean } & Launched)
  | { kind: "refreshRead"; provider: string; launch: LaunchContext; read: RouteReading }
  | { kind: "stopped"; provider: string; cli: UsageSource | null }
  | {
      kind: "recalled";
      provider: string;
      launch: LaunchContext | undefined;
      cli: UsageSource | undefined;
    }
  | { kind: "restored"; conflict: boolean }
  | { kind: "forgotten" };

export type SessionEffect =
  | { kind: "clearConflict" }
  | { kind: "markConflict"; provider: string }
  | { kind: "saveRoute"; provider: string; launch: LaunchContext };

export const unknownSession: SessionState = {
  started: false,
  restored: false,
  latest: null,
  opening: null,
  observed: new Map(),
  waiting: [],
  pending: 0,
  conflict: false,
};

function observe(state: SessionState, provider: string, cli: UsageSource | null): SessionState {
  const noted = state.observed.get(provider);
  const known =
    noted === undefined && state.opening?.provider === provider ? state.opening.launch.cli : noted;
  return {
    ...state,
    observed: new Map(state.observed).set(provider, cli),
    conflict: state.conflict || (known !== undefined && known !== cli),
  };
}

function compared(state: SessionState): SessionState {
  const { opening } = state;
  if (!opening || opening.reading) return state;
  const cli = state.observed.get(opening.provider);
  const disagrees =
    (cli !== undefined && opening.launch.cli !== undefined && cli !== opening.launch.cli) ||
    state.waiting.some(({ launch, read }) => !agrees(opening.launch, launch, read));
  return { ...state, waiting: [], conflict: state.conflict || disagrees };
}

function next(state: SessionState, event: SessionEvent): SessionState {
  switch (event.kind) {
    case "opened": {
      const { provider, launch, tokens, reading } = event;
      return {
        ...unknownSession,
        started: true,
        latest: { provider, launch, tokens },
        opening: { provider, launch, seen: true, reading },
        pending: reading ? 1 : 0,
      };
    }
    case "forgotten":
      return { ...unknownSession, started: true };
    case "openingRead": {
      const { opening } = state;
      if (!opening) return state;
      const { route, cli, selection } = event.read;
      const launch = {
        ...(route ? routed(opening.launch, route) : opening.launch),
        ...(cli ? { cli } : {}),
        ...(selection ? { selection } : {}),
      };
      return {
        ...state,
        pending: state.pending - 1,
        opening: { ...opening, launch, reading: false },
      };
    }
    case "refreshed": {
      const { provider, launch, tokens, reading } = event;
      return {
        ...state,
        latest: { provider, launch, tokens },
        opening: state.opening ?? { provider, launch, seen: false, reading: false },
        pending: state.pending + (reading ? 1 : 0),
      };
    }
    case "refreshRead": {
      const { provider, launch, read } = event;
      const settled = { ...state, pending: state.pending - 1 };
      const noted = read.cli ? observe(settled, provider, read.cli) : settled;
      // The opening on another provider keeps no record of this gateway, so a login configured later would pass for it.
      const unrecorded =
        state.opening?.provider !== provider &&
        (gatewayRoute(read.route) !== undefined || isAddedSelection(read.selection));
      return {
        ...noted,
        waiting: [...noted.waiting, { launch, read }],
        conflict: noted.conflict || unrecorded,
      };
    }
    case "stopped":
      // A stop on a provider the session did not open on must not count as a conflict by itself: it only shows that an
      // opening was missed.
      return observe(state, event.provider, event.cli);
    case "recalled": {
      const { provider, launch, cli } = event;
      const proof =
        launch && (gatewayRoute(launch.route) || launch.cli || launch.selection)
          ? launch
          : undefined;
      if (state.started || !(proof || cli)) return state;
      const noted = cli && !launch?.cli ? observe(state, provider, cli) : state;
      return {
        ...noted,
        ...(proof
          ? {
              latest: state.latest ?? { provider, launch: proof, tokens: undefined },
              opening: { provider, launch: proof, seen: false, reading: false },
            }
          : {}),
      };
    }
    case "restored":
      return state.started
        ? state
        : { ...state, restored: true, conflict: state.conflict || event.conflict };
  }
}

export function transition(
  before: SessionState,
  event: SessionEvent,
): { state: SessionState; effects: SessionEffect[] } {
  const state = compared(next(before, event));
  const effects: SessionEffect[] = [];
  if (event.kind === "opened" || event.kind === "forgotten")
    effects.push({ kind: "clearConflict" });
  else if (state.conflict && !before.conflict && event.kind !== "restored") {
    const provider = "provider" in event ? event.provider : state.opening!.provider;
    effects.push({ kind: "markConflict", provider });
  }
  if (event.kind === "openingRead" && state.opening) {
    effects.push({
      kind: "saveRoute",
      provider: state.opening.provider,
      launch: state.opening.launch,
    });
  }
  return { state, effects };
}

export const verifiesRoute = (source: UsageSource): boolean =>
  source === "claude" || source === "codex";

export function certain(
  state: SessionState,
  provider: string,
  launch: LaunchContext | undefined,
  source: UsageSource,
): boolean {
  if (!verifiesRoute(source)) return true;
  const cli = launch?.cli ?? state.observed.get(provider);
  return (
    !state.conflict &&
    state.pending === 0 &&
    (state.started || state.restored) &&
    (cli === undefined || cli === source)
  );
}

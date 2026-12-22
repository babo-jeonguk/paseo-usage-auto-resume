import { isLater } from "./decisions";
import type { ResumeJob } from "./store";

/** The user-message times one ended turn observes across its reads, and the one retirement they can justify. */
export interface MarkerLedger {
  /** The agent's last message time captured before the async timeline read; undefined when unobserved. */
  readonly initialMarker: string | null | undefined;
  /** The latest verified marker by timestamp across all observations; undefined when none was observed. */
  readonly latestMarker: string | null | undefined;
  /** Records a marker one agent read gave; the latest only moves forward in time. */
  observe(marker: string | null): void;
  /** Sets the initial marker from a later read, only when the first read could not supply one. */
  repairInitial(marker: string | null): void;
  /** The message time a plan for this turn is based on: the initial marker, or null when unobserved. */
  baseline(): string | null;
  /** Whether a later read saw a message newer than the observed initial marker. */
  advanced(): boolean;
  /** Whether a verified marker is newer than the seen pending reservation's baseline. */
  newer(): boolean;
  /** Retires the seen pending reservation for the latest newer marker; once per marker, and final on success. */
  retireNewer(): Promise<void>;
}

export function createMarkerLedger(
  start: { seenRow: ResumeJob | null; initialMarker: string | null | undefined; latestMarker: string | null | undefined },
  retire: (row: ResumeJob, marker: string) => Promise<boolean>,
): MarkerLedger {
  const { seenRow } = start;
  let initialMarker = start.initialMarker;
  let latestMarker = start.latestMarker;
  /** Undefined before an attempt, the last attempted marker, or null once the pending row was retired. */
  let retiredMarker: string | null | undefined = undefined;

  /** Keeps the latest verified marker by timestamp; an observed null stays distinct from unobserved. */
  const observe = (marker: string | null): void => {
    if (marker === null) {
      if (latestMarker === undefined) latestMarker = null;
      return;
    }
    if (latestMarker === undefined || latestMarker === null || isLater(marker, latestMarker)) {
      latestMarker = marker;
    }
  };

  return {
    get initialMarker() { return initialMarker; },
    get latestMarker() { return latestMarker; },
    observe,
    repairInitial(marker: string | null): void {
      if (initialMarker === undefined) initialMarker = marker;
    },
    baseline(): string | null {
      return initialMarker ?? null;
    },
    advanced(): boolean {
      return initialMarker !== undefined && isLater(latestMarker, initialMarker);
    },
    /** Whether a verified marker is strictly newer than the original pending row's baseline. */
    newer(): boolean {
      return !!seenRow && seenRow.state === "pending" && typeof latestMarker === "string" &&
        isLater(latestMarker, seenRow.baseline);
    },
    /** Independently retires the pending row seen for the latest verified newer marker, without rechecking unchanged markers. */
    async retireNewer(): Promise<void> {
      if (retiredMarker === null) return;
      const marker = latestMarker;
      if (!seenRow || seenRow.state !== "pending" || typeof marker !== "string") return;
      if (!isLater(marker, seenRow.baseline) || retiredMarker === marker) return;
      retiredMarker = marker;
      if (await retire(seenRow, marker)) retiredMarker = null;
    },
  };
}

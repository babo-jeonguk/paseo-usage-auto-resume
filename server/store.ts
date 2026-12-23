import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { NOTE_MAX_CHARS } from "../shared/prompt";
import { USAGE_SOURCES } from "../shared/settings";
import { createRowFile } from "./row-file";
import type { AtWrite, RouteConflicts } from "./session-freshness";
import { StoredLaunchSchema } from "./session-launch";

const JobSchema = z.object({
  /**
   * What stopped the turn; absent for a usage limit. A kind this version does not know reads as
   * a limit, the way older versions read an overload.
   */
  kind: z.literal("overload").optional().catch(undefined),
  /** Reserved retry stage, retained through sending and verification waits. A damaged one gives up at the next overload after it is sent. */
  overloadStep: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().catch(undefined),
  /**
   * Names one reservation for its whole life: kept when it is moved, switched, noted or planned
   * again, new when a reservation replaces it. Rows saved before it existed get one on reading.
   */
  id: z.string().optional(),
  /** Internal owner of a send in progress; absent on pending, sent and legacy rows. */
  claimId: z.string().optional().catch(undefined),
  agentId: z.string(),
  provider: z.string(),
  /** Reset instant (minute precision) the job waits for; null while it is unknown. */
  resetAt: z.string().nullable(),
  dueAt: z.string(),
  /** The agent's `lastUserMessageAt` when its limited turn ended; any later message cancels. */
  baseline: z.string().nullable(),
  /**
   * When the plugin saw the stop. A prompt Paseo recorded in the timeline after it, as it was
   * submitted, is a new message too. Rows written before it existed go by `baseline` alone.
   */
  stoppedAt: z.string().optional(),
  /** Consecutive automatic continues that stopped again, at a limit or an overload. */
  attempts: z.number().int().nonnegative(),
  state: z.enum(["pending", "sending", "sent"]),
  /** Unchecked in the Auto Resume screen: the due time passes without a continue. */
  enabled: z.boolean().default(true),
  /** Continues sent in a row while the agent's usage windows were not used up. */
  retries: z.number().int().nonnegative().default(0),
  // Earlier versions waited for "credits" recovery; those jobs now wait on their usage windows.
  waiting: z.enum(["auth", "usage"]).optional().catch((context) => context.value === "credits" ? "usage" : undefined),
  /** The CLI the stop happened on; the provider may name another by the due time. Older rows have none. */
  cli: z.enum(USAGE_SOURCES).optional().catch(undefined),
  identity: z.string().optional(),
  /** When `identity` is a gateway's, the fingerprint of its base URL, which tells whether its trust was removed. */
  gatewayUrl: z.string().optional().catch(undefined),
  /** Pin the selected model even when account verification is initially unavailable. */
  model: z.string().optional(),
  launch: StoredLaunchSchema.optional(),
  /**
   * The user's extra instruction for this continue; sent once, then dropped. A damaged one is
   * dropped alone, so it never costs the file its reservations.
   */
  note: z.string().max(NOTE_MAX_CHARS).optional().catch(undefined),
  /** The user chose `dueAt`; a new plan for the reservation keeps it while it is later. */
  userChosenTime: z.literal(true).optional().catch(undefined),
  /**
   * Paseo treated the agent as background when the reservation was made, by its own flag or its
   * workspace's. Absent on rows written before the switch existed; they are decided at delivery.
   */
  background: z.boolean().optional(),
});

type StoredJob = z.infer<typeof JobSchema>;

/** A stored reservation as read: it always has an id. */
export type ResumeJob = StoredJob & { id: string };

export function defaultStorePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "usage-auto-resume", "jobs.json");
}

/** One job per agent, persisted so a daemon or plugin restart keeps the schedule. */
export function createJobStore(path = defaultStorePath(), onChange?: () => void) {
  const file = createRowFile<ResumeJob>({
    path,
    noun: "job",
    field: "jobs",
    decode: (raw) => {
      const checked = JobSchema.safeParse(raw);
      // Stable until the first write stores it: only a write can change `dueAt`.
      return checked.success
        ? { ...checked.data, id: checked.data.id ?? `${checked.data.agentId}@${checked.data.dueAt}` }
        : null;
    },
    onChange,
  });

  return {
    conflicts: createConflictStore(join(dirname(path), "route-conflicts.json")),
    list: () => file.list(),
    /**
     * Applies `change` to the agent's job: a job replaces it, null removes it, undefined keeps it.
     * A job without an id is a new reservation and gets one.
     */
    update: (agentId: string, change: (current: ResumeJob | null) => StoredJob | null | undefined) =>
      file.edit((jobs) => {
        const index = jobs.findIndex((job) => job.agentId === agentId);
        const current = index === -1 ? null : jobs[index]!;
        const changed = change(current);
        if (changed === undefined || (changed === null && current === null)) return { result: current };
        const next = changed && { ...changed, id: changed.id ?? randomUUID() };
        const rest = jobs.filter((job) => job.agentId !== agentId);
        return next ? { rows: [...rest, next], result: next } : { rows: rest, result: null };
      }),
  };
}

const ConflictSchema = z.object({ agentId: z.string(), provider: z.string() });

/**
 * Agents whose session's route became uncertain, kept beside the jobs so a restart before any stop
 * still knows. Only the agent and its provider are saved, never a route. A file that cannot be
 * read fails every call: it may name any agent.
 */
function createConflictStore(path: string): RouteConflicts {
  const file = createRowFile({
    path, noun: "route conflict", field: "conflicts", strict: true,
    decode: (raw) => ConflictSchema.safeParse(raw).data ?? null,
  });
  return {
    list: () => file.list(),
    mark: (agentId: string, provider: string, current: AtWrite) => file.edit((rows) => {
      if (!current() || rows.some((row) => row.agentId === agentId && row.provider === provider)) return { result: undefined };
      return { rows: [...rows.filter((row) => row.agentId !== agentId), { agentId, provider }], result: undefined };
    }),
    clear: (agentId: string) => file.edit((rows) => {
      const rest = rows.filter((row) => row.agentId !== agentId);
      return { rows: rest.length < rows.length ? rest : undefined, result: undefined };
    }),
  };
}

type StoreFiles = ReturnType<typeof createJobStore>;
/** Without `conflicts`, a restart forgets a route conflict no reservation saved. */
export type JobStore = Omit<StoreFiles, "conflicts"> & Partial<Pick<StoreFiles, "conflicts">>;

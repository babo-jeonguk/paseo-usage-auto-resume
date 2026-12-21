import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { NOTE_MAX_CHARS } from "../shared/prompt";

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
  identity: z.string().optional(),
  /** Pin the selected model even when account verification is initially unavailable. */
  model: z.string().optional(),
  launch: z.object({
    env: z.record(z.string(), z.string()), authEnv: z.record(z.string(), z.boolean()),
    /** One-way token fingerprints; rows saved before them load without, and their tokens stay unavailable. */
    fingerprints: z.record(z.string(), z.string()).optional(),
  }).optional(),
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

// Rows are checked one by one: a row this version cannot read costs only its own reservation.
const FileSchema = z.object({ version: z.literal(1), jobs: z.array(z.unknown()) });

export function defaultStorePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "usage-auto-resume", "jobs.json");
}

/** One job per agent, persisted so a daemon or plugin restart keeps the schedule. */
export function createJobStore(path = defaultStorePath(), onChange?: () => void) {
  // Hooks and the tick share one process; a promise chain serializes read-modify-write.
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
  // Each problem is reported once, not on every 30-second read until the next write.
  const reported = new Set<string>();
  const report = (problem: string, detail?: string) => {
    if (reported.has(problem)) return;
    reported.add(problem);
    console.error(`[usage-auto-resume] ${problem}`, ...(detail ? [detail] : []));
  };

  async function read(): Promise<ResumeJob[]> {
    try {
      const parsed = FileSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (parsed.success) {
        const jobs = parsed.data.jobs.flatMap((row) => {
          const checked = JobSchema.safeParse(row);
          return checked.success ? [checked.data] : [];
        });
        if (jobs.length < parsed.data.jobs.length) report("skipped job rows that failed validation");
        // Stable until the first write stores it: only a write can change `dueAt`.
        return jobs.map((job) => ({ ...job, id: job.id ?? `${job.agentId}@${job.dueAt}` }));
      }
      report("job file failed validation; starting empty");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        report("could not read job file; starting empty", String(error));
      }
    }
    return [];
  }

  async function write(jobs: ResumeJob[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify({ version: 1, jobs }, null, 2), "utf8");
    await rename(temp, path);
  }

  return {
    list: () => serialize(read),
    /**
     * Applies `change` to the agent's job: a job replaces it, null removes it, undefined keeps it.
     * A job without an id is a new reservation and gets one.
     */
    update: (agentId: string, change: (current: ResumeJob | null) => StoredJob | null | undefined) =>
      serialize(async (): Promise<ResumeJob | null> => {
        const jobs = await read();
        const index = jobs.findIndex((job) => job.agentId === agentId);
        const current = index === -1 ? null : jobs[index]!;
        const changed = change(current);
        if (changed === undefined || (changed === null && current === null)) return current;
        const next = changed && { ...changed, id: changed.id ?? randomUUID() };
        const rest = jobs.filter((job) => job.agentId !== agentId);
        await write(next ? [...rest, next] : rest);
        // Only a write that changed the file is announced; a no-op update is not.
        onChange?.();
        return next;
      }),
  };
}

export type JobStore = ReturnType<typeof createJobStore>;

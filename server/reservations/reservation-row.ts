import { z } from "zod";
import { NOTE_MAX_CHARS } from "../../shared/prompt";
import { USAGE_SOURCES } from "../../shared/settings";
import { StoredLaunchSchema, StopSelectionSchema } from "../session/session-launch";

const JobSchema = z.object({
  kind: z.literal("overload").optional().catch(undefined),
  overloadStep: z
    .union([z.literal(1), z.literal(2), z.literal(3)])
    .optional()
    .catch(undefined),
  id: z.string().optional(),
  claimId: z.string().optional().catch(undefined),
  agentId: z.string(),
  provider: z.string(),
  resetAt: z.string().nullable(),
  dueAt: z.string(),
  baseline: z.string().nullable(),
  stoppedAt: z.string().optional(),
  attempts: z.number().int().nonnegative(),
  state: z.enum(["pending", "sending", "sent"]),
  enabled: z.boolean().default(true),
  // A waiting resume is stored switched off, so that a version without this field never sends it.
  waitingForYou: z.literal(true).optional().catch(undefined),
  /** The Manual choice has been applied to this reservation, so it must not switch it off again. */
  underManual: z.literal(true).optional().catch(undefined),
  retries: z.number().int().nonnegative().default(0),
  // Earlier plugin versions saved `waiting: "credits"`, which now has to be read as waiting for the usage windows.
  waiting: z
    .enum(["auth", "usage"])
    .optional()
    .catch((context) => (context.value === "credits" ? "usage" : undefined)),
  cli: z.enum(USAGE_SOURCES).optional().catch(undefined),
  identity: z.string().optional(),
  stopSelection: StopSelectionSchema,
  gatewayUrl: z.string().optional().catch(undefined),
  model: z.string().optional(),
  launch: StoredLaunchSchema.optional(),
  /**
   * A damaged note must be dropped alone. Without this `catch` the whole row fails to decode and the reservation is
   * lost.
   */
  note: z.string().max(NOTE_MAX_CHARS).optional().catch(undefined),
  userChosenTime: z.literal(true).optional().catch(undefined),
  background: z.boolean().optional(),
});

export type StoredJob = z.infer<typeof JobSchema>;

export type ResumeJob = StoredJob & { id: string };

/**
 * What stays of a reservation whose ending is settled (see `ENDING_STATUS`). Without it a scan would take the agent's
 * stop for one the plugin missed, and reserve it again.
 */
const SettledStopSchema = z.object({
  state: z.literal("settled"),
  agentId: z.string(),
  provider: z.string(),
  through: z.string(),
});

export type SettledStop = z.infer<typeof SettledStopSchema>;

/** An agent has one row in the job file: its reservation or its settled stop. */
export type StoredRow = ResumeJob | SettledStop;

export const reservationOf = (row: StoredRow | null): ResumeJob | null =>
  row !== null && row.state !== "settled" ? row : null;

export const decodeRow = (raw: unknown): StoredRow | null =>
  decodeResumeJob(raw) ?? SettledStopSchema.safeParse(raw).data ?? null;

function decodeResumeJob(raw: unknown): ResumeJob | null {
  const checked = JobSchema.safeParse(raw);
  // A row saved without an ID must get the same one at every read, or a claim and the user's changes would not match
  // it. `dueAt` can be part of that ID, because only a write changes `dueAt` and the first write stores the ID.
  return checked.success
    ? { ...checked.data, id: checked.data.id ?? `${checked.data.agentId}@${checked.data.dueAt}` }
    : null;
}

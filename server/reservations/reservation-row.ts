import { z } from "zod";
import { NOTE_MAX_CHARS } from "../../shared/prompt";
import { USAGE_SOURCES } from "../../shared/settings";
import { StoredLaunchSchema } from "../session/session-launch";

const JobSchema = z.object({
  kind: z.literal("overload").optional().catch(undefined),
  overloadStep: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().catch(undefined),
  id: z.string().optional(),
  /** Internal owner of a send in progress; absent on pending, sent and legacy rows. */
  claimId: z.string().optional().catch(undefined),
  agentId: z.string(),
  provider: z.string(),
  /** Minute precision; null while it is unknown. */
  resetAt: z.string().nullable(),
  dueAt: z.string(),
  /** The agent's `lastUserMessageAt` when its limited turn ended; any later message cancels. */
  baseline: z.string().nullable(),
  /** When the plugin saw the stop. Rows written before it existed go by `baseline` alone. */
  stoppedAt: z.string().optional(),
  /** Consecutive automatic continues that stopped again, at a limit or an overload. */
  attempts: z.number().int().nonnegative(),
  state: z.enum(["pending", "sending", "sent"]),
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
  model: z.string().optional(),
  launch: StoredLaunchSchema.optional(),
  /** A damaged note is dropped alone, so it never costs the file its reservations. */
  note: z.string().max(NOTE_MAX_CHARS).optional().catch(undefined),
  userChosenTime: z.literal(true).optional().catch(undefined),
  background: z.boolean().optional(),
});

/** A reservation to write: one without an id is new and gets one. */
export type StoredJob = z.infer<typeof JobSchema>;

export type ResumeJob = StoredJob & { id: string };

export function decodeResumeJob(raw: unknown): ResumeJob | null {
  const checked = JobSchema.safeParse(raw);
  // Stable until the first write stores it: only a write can change `dueAt`.
  return checked.success
    ? { ...checked.data, id: checked.data.id ?? `${checked.data.agentId}@${checked.data.dueAt}` }
    : null;
}

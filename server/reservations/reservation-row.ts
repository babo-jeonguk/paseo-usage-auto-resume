import { z } from "zod";
import { NOTE_MAX_CHARS } from "../../shared/prompt";
import { USAGE_SOURCES } from "../../shared/settings";
import { StoredLaunchSchema } from "../session/session-launch";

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

/** A reservation to write: one without an id is new and gets one. */
export type StoredJob = z.infer<typeof JobSchema>;

/** A stored reservation as read: it always has an id. */
export type ResumeJob = StoredJob & { id: string };

/** The reservation a saved row holds, or null when this version cannot read it. */
export function decodeResumeJob(raw: unknown): ResumeJob | null {
  const checked = JobSchema.safeParse(raw);
  // Stable until the first write stores it: only a write can change `dueAt`.
  return checked.success
    ? { ...checked.data, id: checked.data.id ?? `${checked.data.agentId}@${checked.data.dueAt}` }
    : null;
}

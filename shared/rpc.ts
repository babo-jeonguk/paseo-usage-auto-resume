import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { NOTE_MAX_CHARS } from "./prompt";
import { GATEWAY_URL_MAX_CHARS, TRUSTED_GATEWAY_CLIS, USAGE_SOURCES } from "./settings";

/**
 * A revision pushed after a reservation or a result is written. Clients refetch through the list
 * RPCs and keep a slow full refresh as the safety net.
 */
export const changesSubscription = defineSubscription({
  name: "auto-resume.changes",
  input: z.object({}),
  event: z.object({ revision: z.number().int().nonnegative() }),
});

/** The check a reservation waits on instead of a promised continue: the account, or its usage. */
export const WaitingSchema = z.enum(["auth", "usage"]);

export type Waiting = z.infer<typeof WaitingSchema>;

export const ScheduledJobSchema = z.object({
  kind: z.literal("overload").optional(),
  /** The reservation, kept while it is moved, switched or planned again; a replacement has another. */
  id: z.string(),
  agentId: z.string(),
  provider: z.string(),
  /** The provider's current name in Paseo; absent from older servers and for a provider Paseo no longer lists. */
  providerLabel: z.string().optional(),
  /** Composer placement; optional for older server responses, null when unavailable. */
  workspaceId: z.string().nullable().optional(),
  title: z.string().nullable(),
  projectName: z.string().nullable(),
  workspaceName: z.string().nullable(),
  /** Reset instant the continue waits for; null while it is unknown and rechecked. */
  resetAt: z.string().nullable(),
  dueAt: z.string(),
  enabled: z.boolean(),
  /** The continue is being delivered right now. */
  sending: z.boolean(),
  /** This row's time is a status check, not a promised continue. */
  waiting: WaitingSchema.optional(),
  /** The user's extra instruction sent after the continue prompt; older servers never send it. */
  note: z.string().optional(),
  /** Paseo treats the agent as background: its own flag or its workspace's. */
  background: z.boolean(),
});

export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;

export const listScheduledRpc = defineRpc({
  name: "auto-resume.list",
  input: z.object({}),
  output: z.object({ jobs: z.array(ScheduledJobSchema) }),
});

export const setEnabledRpc = defineRpc({
  name: "auto-resume.set-enabled",
  /** `id` and `dueAt` are the reservation and time the screen showed. */
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string(), enabled: z.boolean() }),
  /** False when the job already ran, was canceled, or was rescheduled since it was shown. */
  output: z.object({ changed: z.boolean() }),
});

export const RescheduleResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true), dueAt: z.string() }),
  z.object({
    changed: z.literal(false),
    /**
     * `changed`: the job already ran, was canceled or replaced, or moved since it was shown.
     * `sending`: the continue is being delivered. `too-early`: before the limit reset plus
     * grace, or a minute from now; `earliest` is the first whole minute at or after that.
     * `too-late`: more than a week out.
     */
    reason: z.enum(["changed", "sending", "too-early", "too-late"]),
    earliest: z.string().optional(),
  }),
]);

export type RescheduleResult = z.infer<typeof RescheduleResultSchema>;

export const rescheduleRpc = defineRpc({
  name: "auto-resume.reschedule",
  /** `id` and `dueAt` are the reservation and time the screen showed; `newDueAt` replaces the time. */
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string(), newDueAt: z.iso.datetime() }),
  output: RescheduleResultSchema,
});

export const SetNoteResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true) }),
  /** `changed`: it already ran, was canceled or replaced; a move does not refuse a note. `sending`: being delivered. */
  z.object({ changed: z.literal(false), reason: z.enum(["changed", "sending"]) }),
]);

export type SetNoteResult = z.infer<typeof SetNoteResultSchema>;

export const setNoteRpc = defineRpc({
  name: "auto-resume.set-note",
  /** An empty or blank note removes it. `id` is the reservation the screen showed, wherever it has moved. */
  input: z.object({ agentId: z.string(), id: z.string(), note: z.string().max(NOTE_MAX_CHARS) }),
  output: SetNoteResultSchema,
});

export const setAllEnabledRpc = defineRpc({
  name: "auto-resume.set-all-enabled",
  /** The rows the screen showed; jobs scheduled since, or being sent, are left alone. */
  input: z.object({ enabled: z.boolean(), jobs: z.array(z.object({ agentId: z.string(), id: z.string(), dueAt: z.string() })) }),
  /** How many jobs flipped. */
  output: z.object({ changed: z.number().int().nonnegative() }),
});

/** How a reservation ended; only final results, never time changes or toggles. */
export const HistoryOutcomeSchema = z.enum([
  /** The continue prompt was sent. */
  "continued",
  /** Sending the continue threw. */
  "send_failed",
  /** The reservation was turned off when its time came. */
  "skipped",
  /** A safety check, agent activity or a setting removed it. */
  "canceled",
  /** The retry bound was reached. */
  "gave_up",
  /** A restart found it mid-send and dropped it. */
  "interrupted",
]);

export type HistoryOutcome = z.infer<typeof HistoryOutcomeSchema>;

export const HistoryReasonSchema = z.enum([
  // canceled
  "turn_started", "new_message", "turn_finished", "agent_missing", "archived",
  "provider_changed", "model_changed", "agent_busy", "permission",
  "account_changed", "api_route", "provider_off", "background_off", "unsupported_cli", "overload_off",
  "subagent",
  // gave_up
  "attempts", "retries", "overload_retries",
]);

export type HistoryReason = z.infer<typeof HistoryReasonSchema>;

export const ResumeNowResultSchema = z.discriminatedUnion("result", [
  /** The continue was sent. */
  z.object({ result: z.literal("sent") }),
  /** Not sent, the reservation unchanged: usage is used up until `until`, when that is known. */
  z.object({ result: z.literal("used_up"), until: z.string().nullable() }),
  /** Not sent, the reservation unchanged: the account or its usage could not be verified. */
  z.object({ result: z.literal("unverified"), waiting: WaitingSchema }),
  /** A safety check, setting or account change removed the reservation, as an automatic continue would. */
  z.object({ result: z.literal("canceled"), reason: HistoryReasonSchema }),
  /** Sending threw; the reservation was removed. */
  z.object({ result: z.literal("send_failed") }),
  /** Not sent, the reservation unchanged: the agent is running a turn the user did not start. */
  z.object({ result: z.literal("busy") }),
  /** Already being sent. */
  z.object({ result: z.literal("sending") }),
  /** Already ran, was canceled or replaced, or moved since it was shown. */
  z.object({ result: z.literal("changed") }),
  /** Settings could not be read, so nothing was checked or sent. */
  z.object({ result: z.literal("unavailable") }),
]);

export type ResumeNowResult = z.infer<typeof ResumeNowResultSchema>;

export const resumeNowRpc = defineRpc({
  name: "auto-resume.resume-now",
  /** `id` and `dueAt` are the reservation and time the screen showed. */
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string() }),
  output: ResumeNowResultSchema,
});

export const HistoryEntrySchema = z.object({
  kind: z.literal("overload").optional(),
  id: z.string(),
  /** When the result was recorded. */
  at: z.string(),
  agentId: z.string(),
  provider: z.string(),
  outcome: HistoryOutcomeSchema,
  reason: HistoryReasonSchema.optional(),
  /** The conversation title when recorded, so a deleted agent still has a name. */
  title: z.string().nullable(),
  /** What started the attempt; absent for automatic results and for entries older versions wrote. */
  trigger: z.enum(["manual"]).optional(),
});

export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const HistoryRowSchema = HistoryEntrySchema.extend({
  /** The provider's current name in Paseo; absent from older servers and for a provider Paseo no longer lists. */
  providerLabel: z.string().optional(),
  /** The live agent's workspace for opening it; null once the agent is gone. */
  workspaceId: z.string().nullable(),
  /** The agent still exists but is archived, so its conversation cannot be opened. */
  archived: z.boolean(),
  /** The live agent is background now; false once it is gone or not readable as such. */
  background: z.boolean(),
});

export type HistoryRow = z.infer<typeof HistoryRowSchema>;

export const listHistoryRpc = defineRpc({
  name: "auto-resume.history",
  input: z.object({}),
  /** Newest first. */
  output: z.object({ entries: z.array(HistoryRowSchema) }),
});

export const DiscoveredProviderSchema = z.object({
  id: z.string(),
  label: z.string(),
  cli: z.enum(USAGE_SOURCES),
  /** False when the provider is turned off in Paseo itself, so it starts no agents. */
  paseoEnabled: z.boolean(),
  /** Email the CLI signs in as; null for Antigravity or OpenCode, or when it cannot be read. */
  account: z.string().nullable(),
});

export type DiscoveredProvider = z.infer<typeof DiscoveredProviderSchema>;

export const listProvidersRpc = defineRpc({
  name: "auto-resume.providers",
  input: z.object({}),
  output: z.object({ providers: z.array(DiscoveredProviderSchema) }),
});

export const discoverGatewayRpc = defineRpc({
  name: "auto-resume.discover-gateway",
  /** `cli` is the CLI the screen showed for the provider. */
  input: z.object({ id: z.string().min(1), cli: z.enum(TRUSTED_GATEWAY_CLIS) }),
  /** A normalized base URL to suggest, never trusted by itself; null when there is none to suggest. */
  output: z.object({ url: z.string().max(GATEWAY_URL_MAX_CHARS).nullable() }),
});

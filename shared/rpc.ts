import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { NOTE_MAX_CHARS } from "./prompt";
import { GATEWAY_URL_MAX_CHARS, TRUSTED_GATEWAY_CLIS, USAGE_SOURCES } from "./settings";

export const changesSubscription = defineSubscription({
  name: "auto-resume.changes",
  input: z.object({}),
  event: z.object({ revision: z.number().int().nonnegative() }),
});

const WaitingSchema = z.enum(["auth", "usage"]);

export type Waiting = z.infer<typeof WaitingSchema>;

const ScheduledJobSchema = z.object({
  kind: z.literal("overload").optional(),
  id: z.string(),
  agentId: z.string(),
  provider: z.string(),
  providerLabel: z.string().optional(),
  workspaceId: z.string().nullable().optional(),
  title: z.string().nullable(),
  projectName: z.string().nullable(),
  workspaceName: z.string().nullable(),
  resetAt: z.string().nullable(),
  dueAt: z.string(),
  enabled: z.boolean(),
  waitingForYou: z.boolean().optional(),
  sending: z.boolean(),
  waiting: WaitingSchema.optional(),
  note: z.string().optional(),
  background: z.boolean(),
  // COMPAT(serverPaseo): added in v0.23.0; remove once floor >= v0.23.0 and no app or daemon still runs a
  // plugin version without the field (they update separately).
  editable: z.boolean().optional(),
});

export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;

export const listScheduledRpc = defineRpc({
  name: "auto-resume.list",
  input: z.object({}),
  output: z.object({ jobs: z.array(ScheduledJobSchema) }),
});

const SetEnabledResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true) }),
  z.object({ changed: z.literal(false), resumeNowOnly: z.literal(true).optional() }),
]);

export type SetEnabledResult = z.infer<typeof SetEnabledResultSchema>;

export const setEnabledRpc = defineRpc({
  name: "auto-resume.set-enabled",
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string(), enabled: z.boolean() }),
  output: SetEnabledResultSchema,
});

const RescheduleResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true), dueAt: z.string() }),
  z.object({
    changed: z.literal(false),
    reason: z.enum(["changed", "sending", "too-early", "too-late"]),
    earliest: z.string().optional(),
    resumeNowOnly: z.literal(true).optional(),
  }),
]);

export type RescheduleResult = z.infer<typeof RescheduleResultSchema>;

export const rescheduleRpc = defineRpc({
  name: "auto-resume.reschedule",
  input: z.object({
    agentId: z.string(),
    id: z.string(),
    dueAt: z.string(),
    newDueAt: z.iso.datetime(),
  }),
  output: RescheduleResultSchema,
});

const SetNoteResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true) }),
  z.object({ changed: z.literal(false), reason: z.enum(["changed", "sending"]) }),
]);

export type SetNoteResult = z.infer<typeof SetNoteResultSchema>;

export const setNoteRpc = defineRpc({
  name: "auto-resume.set-note",
  input: z.object({ agentId: z.string(), id: z.string(), note: z.string().max(NOTE_MAX_CHARS) }),
  output: SetNoteResultSchema,
});

export const setAllEnabledRpc = defineRpc({
  name: "auto-resume.set-all-enabled",
  input: z.object({
    enabled: z.boolean(),
    jobs: z.array(z.object({ agentId: z.string(), id: z.string(), dueAt: z.string() })),
  }),
  output: z.object({ changed: z.number().int().nonnegative() }),
});

/** Removes a resume that waits for the user, without sending it. */
export const dismissRpc = defineRpc({
  name: "auto-resume.dismiss",
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string() }),
  output: z.object({ changed: z.boolean() }),
});

const HistoryOutcomeSchema = z.enum([
  "continued",
  "send_failed",
  "skipped",
  "canceled",
  "gave_up",
  "interrupted",
]);

export type HistoryOutcome = z.infer<typeof HistoryOutcomeSchema>;

export const HistoryReasonSchema = z.enum([
  "turn_started",
  "new_message",
  "turn_finished",
  "agent_missing",
  "archived",
  "provider_changed",
  "model_changed",
  "agent_busy",
  "permission",
  "account_changed",
  "api_route",
  "provider_off",
  "background_off",
  "unsupported_cli",
  "overload_off",
  "subagent",
  "attempts",
  "retries",
  "overload_retries",
]);

export type HistoryReason = z.infer<typeof HistoryReasonSchema>;

const ResumeNowResultSchema = z.discriminatedUnion("result", [
  z.object({ result: z.literal("sent") }),
  z.object({ result: z.literal("used_up"), until: z.string().nullable() }),
  z.object({ result: z.literal("unverified"), waiting: WaitingSchema }),
  z.object({ result: z.literal("canceled"), reason: HistoryReasonSchema }),
  z.object({ result: z.literal("send_failed") }),
  z.object({ result: z.literal("busy") }),
  z.object({ result: z.literal("sending") }),
  z.object({ result: z.literal("changed") }),
  z.object({ result: z.literal("unavailable") }),
]);

export type ResumeNowResult = z.infer<typeof ResumeNowResultSchema>;

export const resumeNowRpc = defineRpc({
  name: "auto-resume.resume-now",
  input: z.object({ agentId: z.string(), id: z.string(), dueAt: z.string() }),
  output: ResumeNowResultSchema,
});

export const HistoryEntrySchema = z.object({
  kind: z.literal("overload").optional(),
  id: z.string(),
  at: z.string(),
  agentId: z.string(),
  provider: z.string(),
  outcome: HistoryOutcomeSchema,
  reason: HistoryReasonSchema.optional(),
  title: z.string().nullable(),
  trigger: z.enum(["manual"]).optional(),
  // A separate field, not an outcome: apps and daemons without it must still read the entry, as a skip.
  dismissed: z.literal(true).optional(),
});

export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

const HistoryRowSchema = HistoryEntrySchema.extend({
  providerLabel: z.string().optional(),
  workspaceId: z.string().nullable(),
  archived: z.boolean(),
  background: z.boolean(),
});

export type HistoryRow = z.infer<typeof HistoryRowSchema>;

export const listHistoryRpc = defineRpc({
  name: "auto-resume.history",
  input: z.object({}),
  output: z.object({ entries: z.array(HistoryRowSchema) }),
});

const DiscoveredProviderSchema = z.object({
  id: z.string(),
  label: z.string(),
  cli: z.enum(USAGE_SOURCES),
  paseoEnabled: z.boolean(),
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
  input: z.object({ id: z.string().min(1), cli: z.enum(TRUSTED_GATEWAY_CLIS) }),
  output: z.object({ url: z.string().max(GATEWAY_URL_MAX_CHARS).nullable() }),
});

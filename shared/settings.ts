import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const USAGE_SOURCES = ["claude", "codex", "antigravity", "opencode"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const TRUSTED_GATEWAY_CLIS = ["claude", "codex"] as const;
export type TrustedGatewayCli = (typeof TRUSTED_GATEWAY_CLIS)[number];
export type TrustedGateways = Record<TrustedGatewayCli, string[]>;

/** An http(s) base URL without credentials, query or fragment, with no trailing slash. */
export function normalizeGatewayUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try { url = new URL(trimmed); } catch { return null; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

const TrustedGatewayUrlSchema = z.string().trim().max(2048)
  .refine((value) => normalizeGatewayUrl(value) !== null, "Enter an http(s) base URL without credentials, query or fragment")
  .transform((value) => normalizeGatewayUrl(value)!);
const TrustedGatewaysSchema = z.object({
  claude: z.array(TrustedGatewayUrlSchema).max(32).default([]),
  codex: z.array(TrustedGatewayUrlSchema).max(32).default([]),
}).refine(
  (gateways) => TRUSTED_GATEWAY_CLIS.every((cli) => new Set(gateways[cli]).size === gateways[cli].length),
  "Duplicate trusted gateway URL",
).default({ claude: [], codex: [] });

export const ProviderSettingsSchema = z.object({
  /** Providers turned off by the user; every other Claude, Codex, Antigravity, or OpenCode provider resumes. */
  disabledProviders: z.array(z.string().min(1)).default([]),
  /** Resume agents Paseo treats as background: a background agent, or an agent in a background workspace. */
  resumeBackground: z.boolean().default(false),
  /** Opt-in subscription gateway base URLs per CLI; empty excludes every base-URL route. */
  trustedGateways: TrustedGatewaysSchema,
});

export type ProviderSettings = z.output<typeof ProviderSettingsSchema>;
export const DEFAULT_PROVIDER_SETTINGS = ProviderSettingsSchema.parse({});

/** Version 1 chose one exact provider ID per CLI. Read only to tell a valid file from a damaged one. */
const LegacyProviderId = z.string().trim().regex(/^[a-z][a-z0-9-]*$/);
const ProviderSettingsV1Schema = z
  .object({
    claudeProvider: LegacyProviderId.default("claude"),
    codexProvider: LegacyProviderId.default("codex"),
    antigravityProvider: LegacyProviderId.default("antigravity"),
  })
  .refine((values) => new Set([values.claudeProvider, values.codexProvider, values.antigravityProvider]).size === 3);

export const providerSettings = defineSettings({
  id: "providers",
  scope: "host",
  // Added `resumeBackground` and `trustedGateways` without a version bump: a stored version 2
  // file that lacks them parses with background off and no trusted gateways, so no migration is needed.
  version: 2,
  schema: ProviderSettingsSchema,
  // An upgraded host starts with every provider on, like a new install. A version 1 file that
  // did not parse stays unreadable, so resumes keep waiting instead of taking the defaults.
  migrate: (values, fromVersion) => {
    if (fromVersion !== 1) throw new Error(`Unknown provider settings version ${fromVersion}`);
    ProviderSettingsV1Schema.parse(values);
    return DEFAULT_PROVIDER_SETTINGS;
  },
});

export function isProviderOn(provider: string, settings: ProviderSettings): boolean {
  return !settings.disabledProviders.includes(provider);
}

/**
 * The full settings document after turning one provider on or off. A settings save replaces the
 * whole document, so every other value must travel with the change; a save that carried only the
 * disabled list would reset the background switch to its default. The input is not changed.
 */
export function switchProvider(values: ProviderSettings, provider: string, on: boolean): ProviderSettings {
  if (isProviderOn(provider, values) === on) return values;
  const others = values.disabledProviders.filter((id) => id !== provider);
  return { ...values, disabledProviders: [...new Set(on ? others : [...others, provider])].sort() };
}

/** Longest custom continue prompt; the default is about 700 characters. */
export const PROMPT_MAX_CHARS = 4000;

export const ResumeSettingsSchema = z.object({
  /** Labs: bounded retries after a provider capacity failure. */
  overloadRetry: z.boolean().default(false),
  /** Null sends the built-in prompt, so its later improvements reach everyone who never changed it. */
  continuePrompt: z.string().trim().min(1).max(PROMPT_MAX_CHARS).nullable().default(null),
});

export type ResumeSettings = z.output<typeof ResumeSettingsSchema>;
export const DEFAULT_RESUME_SETTINGS = ResumeSettingsSchema.parse({});

/**
 * Prompt and Labs settings. Unreadable values still send the built-in prompt; the Labs switch is
 * unknown then, so overload retries are neither made nor canceled by it.
 */
export const resumeSettings = defineSettings({ id: "resume", scope: "host", version: 1, schema: ResumeSettingsSchema });

import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const USAGE_SOURCES = ["claude", "codex", "antigravity", "opencode"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const TRUSTED_GATEWAY_CLIS = ["claude", "codex"] as const;
export type TrustedGatewayCli = (typeof TRUSTED_GATEWAY_CLIS)[number];
export type TrustedGateways = Record<string, { cli: TrustedGatewayCli; urls: string[] }>;

export function normalizeGatewayUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

export const MAX_TRUSTED_GATEWAYS = 32;
export const GATEWAY_URL_MAX_CHARS = 2048;

const TrustedGatewayUrlSchema = z
  .string()
  .trim()
  .max(GATEWAY_URL_MAX_CHARS)
  .refine(
    (value) => normalizeGatewayUrl(value) !== null,
    "Enter an http(s) base URL without credentials, query or fragment",
  )
  .transform((value) => normalizeGatewayUrl(value)!);
const TrustedGatewaysSchema = z
  .record(
    z.string().min(1),
    z.object({
      cli: z.enum(TRUSTED_GATEWAY_CLIS),
      urls: z
        .array(TrustedGatewayUrlSchema)
        .max(MAX_TRUSTED_GATEWAYS)
        .refine((urls) => new Set(urls).size === urls.length, "Duplicate trusted gateway URL"),
    }),
  )
  .default({});

export const ProviderSettingsSchema = z.object({
  disabledProviders: z.array(z.string().min(1)).default([]),
  manualProviders: z.array(z.string().min(1)).default([]),
  resumeBackground: z.boolean().default(false),
  trustedGateways: TrustedGatewaysSchema,
});

export type ProviderSettings = z.output<typeof ProviderSettingsSchema>;
export const DEFAULT_PROVIDER_SETTINGS = ProviderSettingsSchema.parse({});

const LegacyProviderId = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]*$/);
const ProviderSettingsV1Schema = z
  .object({
    claudeProvider: LegacyProviderId.default("claude"),
    codexProvider: LegacyProviderId.default("codex"),
    antigravityProvider: LegacyProviderId.default("antigravity"),
  })
  .refine(
    (values) =>
      new Set([values.claudeProvider, values.codexProvider, values.antigravityProvider]).size === 3,
  );

export const providerSettings = defineSettings({
  id: "providers",
  scope: "host",
  version: 2,
  schema: ProviderSettingsSchema,
  // A damaged version 1 file must throw here: automatic resumes then wait, while the defaults would turn every provider
  // on.
  migrate: (values, fromVersion) => {
    if (fromVersion !== 1) throw new Error(`Unknown provider settings version ${fromVersion}`);
    ProviderSettingsV1Schema.parse(values);
    return DEFAULT_PROVIDER_SETTINGS;
  },
});

export const PROVIDER_CHOICES = ["automatic", "manual", "off"] as const;
export type ProviderChoice = (typeof PROVIDER_CHOICES)[number];

/** Off wins for a provider in both lists: versions without the Manual list add to the off list alone. */
export function providerChoice(provider: string, settings: ProviderSettings): ProviderChoice {
  if (settings.disabledProviders.includes(provider)) return "off";
  return settings.manualProviders.includes(provider) ? "manual" : "automatic";
}

export function isProviderOn(provider: string, settings: ProviderSettings): boolean {
  return providerChoice(provider, settings) !== "off";
}

export function trustedUrls(
  gateways: TrustedGateways | undefined,
  provider: string,
  cli: UsageSource,
): readonly string[] {
  const entry = gateways && Object.hasOwn(gateways, provider) ? gateways[provider] : undefined;
  return entry?.cli === cli ? entry.urls : [];
}

export const PROMPT_MAX_CHARS = 4000;

export const ResumeSettingsSchema = z.object({
  overloadRetry: z.boolean().default(false),
  continuePrompt: z.string().trim().min(1).max(PROMPT_MAX_CHARS).nullable().default(null),
});

export type ResumeSettings = z.output<typeof ResumeSettingsSchema>;
export const DEFAULT_RESUME_SETTINGS = ResumeSettingsSchema.parse({});

export const resumeSettings = defineSettings({
  id: "resume",
  scope: "host",
  version: 1,
  schema: ResumeSettingsSchema,
});

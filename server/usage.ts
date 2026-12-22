import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageSource } from "../shared/settings";
import { accountDirectoryOverride, type DaemonConfig } from "./provider-config";

/** The usage source that reports an agent's subscription, and the account the agent signs in as. */
interface Account {
  sourceId: string;
  email: string | null;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function jwtClaims(token: unknown): unknown {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** Claude Code records the signed-in account in `.claude.json`: in the config dir when set, else the home. */
async function claudeEmail(configDir: string | null): Promise<string | null> {
  const file = configDir ? join(configDir, ".claude.json") : join(homedir(), ".claude.json");
  return text(field(field(await readJson(file), "oauthAccount"), "emailAddress"));
}

/** Reads only the email claims of the Codex login, in the order Paseo's Codex usage source labels it. */
async function codexEmail(codexHome: string): Promise<string | null> {
  const tokens = field(await readJson(join(codexHome, "auth.json")), "tokens");
  const access = jwtClaims(field(tokens, "access_token"));
  const id = jwtClaims(field(tokens, "id_token"));
  return (
    text(field(field(access, "https://api.openai.com/profile"), "email")) ??
    text(field(access, "email")) ??
    text(field(field(id, "https://api.openai.com/profile"), "email")) ??
    text(field(id, "email"))
  );
}

/** The account an agent of this provider runs under, read from the same home its CLI uses. */
async function accountIn(config: DaemonConfig, provider: string, source: Exclude<UsageSource, "antigravity" | "opencode">): Promise<Account> {
  if (source === "codex") {
    const codexHome = accountDirectoryOverride(config, provider, "codex", process.env) ?? join(homedir(), ".codex");
    return { sourceId: "codex", email: await codexEmail(codexHome) };
  }
  return { sourceId: "claude", email: await claudeEmail(accountDirectoryOverride(config, provider, "claude", process.env)) };
}

/** The email an agent of this provider signs in as, or null when it cannot be read. */
export async function accountEmail(
  config: DaemonConfig,
  provider: string,
  source: Exclude<UsageSource, "antigravity">,
): Promise<string | null> {
  // OpenCode keeps no email next to its credentials for this plugin to read.
  if (source === "opencode") return null;
  return (await accountIn(config, provider, source)).email;
}

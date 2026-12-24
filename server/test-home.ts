import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loaded before every test file, so none depends on the logins, settings files or gateways of the
// machine running it.

/** A home or project folder that exists on no machine; a test that needs a real one makes its own. */
export const nowhere = join(tmpdir(), `usage-auto-resume-${randomUUID()}`);
process.env.CLAUDE_CONFIG_DIR = nowhere;
process.env.CODEX_HOME = nowhere;
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI)_|^CLAUDE_CODE_(USE_|OAUTH_TOKEN$)|^CODEX_(API_KEY|ACCESS_TOKEN)$/.test(key)) delete process.env[key];

/** Read in place of the machine's managed Claude settings: missing, unless a test writes it. */
export const managedSettings = join(tmpdir(), `usage-auto-resume-managed-${randomUUID()}.json`);
/** Where Claude keeps them on each platform. Written out here too, so the product's own list is never touched. */
const MANAGED = [
  "/etc/claude-code/managed-settings.json",
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "C:\\Program Files\\ClaudeCode\\managed-settings.json",
];
const { readFile } = fs;
type Read = (path: unknown, ...options: unknown[]) => unknown;
fs.readFile = ((path, ...options) => (readFile as Read)(MANAGED.includes(path as string) ? managedSettings : path, ...options)) as Read as typeof readFile;
// Named imports of `readFile` follow only once told.
syncBuiltinESMExports();

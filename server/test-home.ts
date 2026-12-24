import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_SETTINGS } from "./trusted-gateway";

// Loaded before every test file, so none depends on the logins, settings files or gateways of the
// machine running it.

/** A home or project folder that exists on no machine; a test that needs a real one makes its own. */
export const nowhere = join(tmpdir(), `usage-auto-resume-${randomUUID()}`);
process.env.CLAUDE_CONFIG_DIR = nowhere;
process.env.CODEX_HOME = nowhere;
for (const platform of ["linux", "darwin", "win32"] as const) MANAGED_SETTINGS[platform] = join(nowhere, "managed-settings.json");
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI)_|^CLAUDE_CODE_(USE_|OAUTH_TOKEN$)|^CODEX_(API_KEY|ACCESS_TOKEN)$/.test(key)) delete process.env[key];

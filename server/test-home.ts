import { tmpdir } from "node:os";
import { join } from "node:path";

// Loaded before every test file, so none depends on the logins, settings files or gateways of the
// machine running it. The folder is never created; a test that needs one names its own.
const nowhere = join(tmpdir(), "usage-auto-resume-no-home");
process.env.CLAUDE_CONFIG_DIR = nowhere;
process.env.CODEX_HOME = nowhere;
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI)_|^CLAUDE_CODE_(USE_|OAUTH_TOKEN$)|^CODEX_(API_KEY|ACCESS_TOKEN)$/.test(key)) delete process.env[key];

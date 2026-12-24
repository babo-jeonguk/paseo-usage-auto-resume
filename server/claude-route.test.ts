import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claudeBaseUrl } from "./claude-route";
import { managedSettings } from "./test-home";

// Which gateway a Claude session's requests go to.

const A = "https://a.example", B = "https://b.example";

async function claudeFiles(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "claude-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "config"), cwd = join(root, "repo");
  await mkdir(home, { recursive: true });
  await mkdir(join(cwd, ".claude"), { recursive: true });
  const put = (path: string, env: Record<string, string>) => writeFile(path, JSON.stringify({ model: "opus", env }));
  return {
    cwd, env: (extra: Record<string, string> = {}) => ({ CLAUDE_CONFIG_DIR: home, ...extra }),
    user: (env: Record<string, string>) => put(join(home, "settings.json"), env),
    project: (env: Record<string, string>) => put(join(cwd, ".claude", "settings.json"), env),
    local: (env: Record<string, string>) => put(join(cwd, ".claude", "settings.local.json"), env),
    /** The user file as these exact bytes. */
    bytes: (contents: string | Buffer) => writeFile(join(home, "settings.json"), contents),
    /** A user file that is there but cannot be read. */
    unreadable: async () => { await rm(join(home, "settings.json"), { force: true }); await mkdir(join(home, "settings.json")); },
  };
}

// Observed with Claude Code 2.1.354 against two local servers: a user or project settings file's
// `env` wins over the process environment, and `auth status` shows neither URL.
test("Claude's settings files outrank the environment's base URL, the closest file last", async (t) => {
  const files = await claudeFiles(t);
  assert.equal(await claudeBaseUrl(files.env(), files.cwd), undefined);
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), A);
  await files.user({ ANTHROPIC_BASE_URL: B });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), B);
  await files.project({ ANTHROPIC_BASE_URL: "https://project.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "https://project.example");
  await files.local({ ANTHROPIC_BASE_URL: "https://local.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "https://local.example");
  await files.local({ CLAUDE_CODE_USE_BEDROCK: "1" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), undefined, "a cloud switch ignores the base URL");
  await files.unreadable();
  await assert.rejects(claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "a file that cannot be read says nothing");
});

test("outside any project only the user's own settings file counts", async (t) => {
  const files = await claudeFiles(t);
  await files.project({ ANTHROPIC_BASE_URL: "https://project.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A })), A);
  await files.user({ ANTHROPIC_BASE_URL: B });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A })), B);
});

// It also proves that the path read here is the one `test-home` knows for the platform it runs on: any
// other would leave the tests to the machine's own file, or be another platform's, and miss the URL.
test("an administrator's settings file outranks every other one, in a project or outside", async (t) => {
  const files = await claudeFiles(t);
  t.after(() => rm(managedSettings, { force: true }));
  await files.user({ ANTHROPIC_BASE_URL: B });
  await files.local({ ANTHROPIC_BASE_URL: B });
  await writeFile(managedSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: A } }));
  for (const cwd of [files.cwd, undefined]) assert.equal(await claudeBaseUrl(files.env(), cwd), A);
});

// Observed with Claude Code 2.1.354 against two local servers: a byte order mark is accepted, and a
// file it cannot parse is passed over as a whole, so requests go to the environment's URL.
test("a settings file counts exactly when Claude itself can parse it", async (t) => {
  const files = await claudeFiles(t);
  const named = JSON.stringify({ env: { ANTHROPIC_BASE_URL: B } });
  for (const [name, contents, expected] of [
    ["byte order mark", `\ufeff${named}`, B],
    ["UTF-16", Buffer.from(`\ufeff${named}`, "utf16le"), B],
    ["empty", "", A],
    ["cut off", named.slice(0, -1), A],
    ["comment", `// note\n${named}`, A],
  ] as const) {
    await files.bytes(contents);
    assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), expected, name);
  }
});

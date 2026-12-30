import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const API = { claude: "claude", codex: "codex", antigravity: "agy", opencode: "opencode" };
export const OPENCODE_MODEL = "opencode-go/deepseek-v4.1-flash";
export const limitWith = (suite, sec) =>
  suite === "antigravity"
    ? { mode: "limit", resetText: `${sec / 3600}h` }
    : { mode: "limit", resetInSec: sec };

// Turns off the updater that could replace a pinned CLI while a test runs.
export const SELF_UPDATE_OFF = {
  claude: { DISABLE_AUTOUPDATER: "1" },
  codex: {},
  antigravity: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  opencode: { OPENCODE_DISABLE_AUTOUPDATE: "1" },
};

const withCmd = (bin) => (bin ? { command: [bin] } : {});
// Paseo runs Antigravity as an ACP server and requires the subcommand in a command override.
const agyCmd = (bin) => (bin ? { command: [bin, "acp", "--disable-telemetry"] } : {});

// Each CLI gets an empty config home under `root` and the fake API and refusing proxy as its only endpoints.
export async function providerConfig({
  root,
  suites,
  binaries,
  modelUrl,
  proxyUrl,
  openCodeModel = OPENCODE_MODEL,
  claudeExtra = {},
  platform = process.platform,
}) {
  const upper = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost" };
  const proxyEnv =
    platform === "win32"
      ? upper
      : {
          ...upper,
          ...Object.fromEntries(Object.entries(upper).map(([k, v]) => [k.toLowerCase(), v])),
        };
  const claudeEnv = (dir) => ({
    CLAUDE_CODE_OAUTH_TOKEN: "e2e-fixture-only",
    ANTHROPIC_BASE_URL: modelUrl,
    CLAUDE_CONFIG_DIR: join(root, dir),
    ...claudeExtra,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    ...SELF_UPDATE_OFF.claude,
    ...proxyEnv,
  });
  const providers = {};
  if (suites.includes("claude")) {
    providers.claude = { ...withCmd(binaries.claude), env: claudeEnv("claude-cfg") };
    providers["claude-sub"] = {
      extends: "claude",
      label: "Claude Sub",
      ...withCmd(binaries.claude),
      env: claudeEnv("claude-sub-cfg"),
    };
  }
  if (suites.includes("codex")) {
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, "config.toml"),
      `model = "gpt-fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${modelUrl}/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n`,
    );
    providers.codex = {
      ...withCmd(binaries.codex),
      env: {
        CODEX_HOME: codexHome,
        FAKE_KEY: "e2e-fixture-only",
        ...SELF_UPDATE_OFF.codex,
        ...proxyEnv,
      },
    };
  }
  if (suites.includes("antigravity")) {
    const agyHome = join(root, "agy-home");
    await mkdir(join(agyHome, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      join(agyHome, ".gemini", "antigravity-cli", "settings.json"),
      '{"modelProvider":"gemini"}',
    );
    providers.antigravity = {
      ...agyCmd(binaries.antigravity),
      env: {
        HOME: agyHome,
        USERPROFILE: agyHome,
        GEMINI_API_KEY: "e2e-fixture-only",
        GOOGLE_GEMINI_BASE_URL: modelUrl,
        ...SELF_UPDATE_OFF.antigravity,
        ...proxyEnv,
      },
    };
  }
  if (suites.includes("opencode")) {
    // OpenCode keeps config/data/state/cache under XDG homes; its opencode-go provider points at the
    // fake chat-completions API, so the real CLI reports a real free-limit error.
    const ocHome = join(root, "opencode-home");
    for (const dir of ["config/opencode", "data", "state", "cache"])
      await mkdir(join(ocHome, dir), { recursive: true });
    await writeFile(
      join(ocHome, "config", "opencode", "opencode.json"),
      JSON.stringify(
        {
          model: openCodeModel,
          provider: {
            "opencode-go": { options: { baseURL: modelUrl, apiKey: "e2e-fixture-only" } },
          },
        },
        null,
        2,
      ),
    );
    providers.opencode = {
      ...withCmd(binaries.opencode),
      env: {
        HOME: ocHome,
        XDG_CONFIG_HOME: join(ocHome, "config"),
        XDG_DATA_HOME: join(ocHome, "data"),
        XDG_STATE_HOME: join(ocHome, "state"),
        XDG_CACHE_HOME: join(ocHome, "cache"),
        ...SELF_UPDATE_OFF.opencode,
        ...proxyEnv,
      },
    };
  }
  return providers;
}

export async function addCodexAccountFixtures(providers, root, modelUrl) {
  const seats = [];
  for (const name of ["one", "two"]) {
    const id = "account-" + name,
      workspace = "chatgpt-workspace-" + name;
    const dir = join(root, id),
      email = name + "@example.invalid";
    await mkdir(dir, { recursive: true });
    const jwt = (data) =>
      ["fixture", Buffer.from(JSON.stringify(data)).toString("base64url"), "fixture"].join(".");
    const access = jwt({
      email,
      sub: "user-" + name,
      exp: 4102444800,
      "https://api.openai.com/auth": {
        chatgpt_account_id: workspace,
        chatgpt_plan_type: "plus",
        chatgpt_user_id: name,
      },
    });
    await writeFile(
      join(dir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        last_refresh: new Date().toISOString(),
        tokens: {
          id_token: jwt({
            email,
            sub: "user-" + name,
            "https://api.openai.com/auth": { chatgpt_account_id: workspace },
          }),
          access_token: access,
          refresh_token: "fixture-refresh-" + name,
          account_id: workspace,
        },
      }),
    );
    await writeFile(
      join(dir, "config.toml"),
      'model = "gpt-fake"\nmodel_provider = "fixture-' +
        name +
        '"\n[model_providers.fixture-' +
        name +
        ']\nname = "fixture"\nbase_url = ' +
        JSON.stringify(modelUrl + "/v1") +
        '\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n',
    );
    providers[id] = {
      extends: "codex",
      label: "Account " + name,
      instanceSettings: { credentialSource: "cli_login", codexHome: { mode: "custom", path: dir } },
    };
    seats.push({ id, workspace, dir, email, access, route: "fixture-" + name });
  }
  return seats;
}

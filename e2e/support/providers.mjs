import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const API = { claude: 'claude', codex: 'codex', antigravity: 'agy', opencode: 'opencode' };
export const OPENCODE_MODEL = 'opencode-go/deepseek-v4.1-flash';
export const limitWith = (suite, sec) => suite === 'antigravity' ? { mode: 'limit', resetText: `${sec / 3600}h` } : { mode: 'limit', resetInSec: sec };

// Turns off the updater that could replace a pinned CLI while a test runs.
export const SELF_UPDATE_OFF = {
  claude: { DISABLE_AUTOUPDATER: '1' }, codex: {}, antigravity: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, opencode: { OPENCODE_DISABLE_AUTOUPDATE: '1' },
};

const withCmd = (bin) => bin ? { command: [bin] } : {};
// Paseo 0.17 runs Antigravity as an ACP server and requires the subcommand in a command override.
export const agyCmd = (bin, paseoVersion) => {
  // COMPAT(antigravityAcp): added in v0.17.0, remove the version check and the command without `acp` once floor >= v0.17.0.
  const [major, minor] = paseoVersion.split('.').map(Number);
  return !bin ? {} : major > 0 || minor >= 17 ? { command: [bin, 'acp', '--disable-telemetry'] } : { command: [bin] };
};

// Each CLI gets an empty config home under `root` and the fake API and refusing proxy as its only endpoints.
export async function providerConfig({ root, suites, binaries, paseoVersion, modelUrl, proxyUrl, openCodeModel = OPENCODE_MODEL, claudeExtra = {} }) {
  const proxyEnv = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost', https_proxy: proxyUrl, http_proxy: proxyUrl, no_proxy: '127.0.0.1,localhost' };
  const claudeEnv = (dir) => ({ CLAUDE_CODE_OAUTH_TOKEN: 'e2e-fixture-only', ANTHROPIC_BASE_URL: modelUrl, CLAUDE_CONFIG_DIR: join(root, dir),
    ...claudeExtra, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ...SELF_UPDATE_OFF.claude, ...proxyEnv });
  const providers = {};
  if (suites.includes('claude')) {
    providers.claude = { ...withCmd(binaries.claude), env: claudeEnv('claude-cfg') };
    providers['claude-sub'] = { extends: 'claude', label: 'Claude Sub', ...withCmd(binaries.claude), env: claudeEnv('claude-sub-cfg') };
  }
  if (suites.includes('codex')) {
    const codexHome = join(root, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, 'config.toml'), `model = "gpt-fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${modelUrl}/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n`);
    providers.codex = { ...withCmd(binaries.codex), env: { CODEX_HOME: codexHome, FAKE_KEY: 'e2e-fixture-only', ...SELF_UPDATE_OFF.codex, ...proxyEnv } };
  }
  if (suites.includes('antigravity')) {
    const agyHome = join(root, 'agy-home');
    await mkdir(join(agyHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(join(agyHome, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
    providers.antigravity = { ...agyCmd(binaries.antigravity, paseoVersion), env: { HOME: agyHome, USERPROFILE: agyHome, GEMINI_API_KEY: 'e2e-fixture-only', GOOGLE_GEMINI_BASE_URL: modelUrl, ...SELF_UPDATE_OFF.antigravity, ...proxyEnv } };
  }
  if (suites.includes('opencode')) {
    // OpenCode keeps config/data/state/cache under XDG homes; its opencode-go provider points at the
    // fake chat-completions API, so the real CLI reports a real free-limit error.
    const ocHome = join(root, 'opencode-home');
    for (const dir of ['config/opencode', 'data', 'state', 'cache']) await mkdir(join(ocHome, dir), { recursive: true });
    await writeFile(join(ocHome, 'config', 'opencode', 'opencode.json'), JSON.stringify({
      model: openCodeModel,
      provider: { 'opencode-go': { options: { baseURL: modelUrl, apiKey: 'e2e-fixture-only' } } },
    }, null, 2));
    providers.opencode = { ...withCmd(binaries.opencode), env: { HOME: ocHome, XDG_CONFIG_HOME: join(ocHome, 'config'), XDG_DATA_HOME: join(ocHome, 'data'),
      XDG_STATE_HOME: join(ocHome, 'state'), XDG_CACHE_HOME: join(ocHome, 'cache'), ...SELF_UPDATE_OFF.opencode, ...proxyEnv } };
  }
  return providers;
}

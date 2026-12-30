// The provider CLIs the tests install. Policy is here; the exact release and digests of each install are in pins/<id>/.
//
//   node tests/providers/catalog.mjs >> "$GITHUB_OUTPUT"
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SELF_UPDATE_OFF } from "../../e2e/support/providers.mjs";
import { isExactStableVersion as isExactVersion } from "../simulation/paseo-versions.mjs";

export const PINS = fileURLToPath(new URL("./pins", import.meta.url));

// `selfUpdate` is the environment an installed CLI needs to stay at its pin. `native` is where an npm install puts the
// native executable; the install scripts of Claude Code and OpenCode copy it over their own bin file.
export const PROVIDERS = {
  claude: {
    name: "Claude Code",
    command: "claude",
    package: "@anthropic-ai/claude-code",
    selfUpdate: SELF_UPDATE_OFF.claude,
    native: () => ({ folder: "@anthropic-ai/claude-code/bin", file: "claude.exe" }),
    notes: (version) => `https://github.com/anthropics/claude-code/releases/tag/v${version}`,
  },
  codex: {
    name: "Codex CLI",
    command: "codex",
    package: "@openai/codex",
    selfUpdate: SELF_UPDATE_OFF.codex,
    native: (platform) => ({
      folder: `@openai/codex-${platform}/vendor`,
      file: platform.startsWith("win32") ? "codex.exe" : "codex",
    }),
    notes: (version) => `https://github.com/openai/codex/releases/tag/rust-v${version}`,
  },
  antigravity: {
    name: "Antigravity CLI",
    command: "agy",
    repository: "google-antigravity/antigravity-cli",
    selfUpdate: SELF_UPDATE_OFF.antigravity,
    notes: (version) =>
      `https://github.com/google-antigravity/antigravity-cli/releases/tag/${version}`,
  },
  opencode: {
    name: "OpenCode",
    command: "opencode",
    package: "@opencode/cli",
    selfUpdate: SELF_UPDATE_OFF.opencode,
    native: () => ({ folder: "@opencode/cli/bin", file: "opencode.exe" }),
    notes: (version) => `https://github.com/anomalyco/opencode/releases/tag/v${version}`,
  },
};

// `probe` is how far a fixture login gets: `account` reads a subscription, `handshake` starts the CLI's server, `launch`
// only starts the CLI. A `held` install keeps its release when the provider's others move.
export const INSTALLS = [
  { id: "claude-native", provider: "claude", kind: "claude-native", probe: "account" },
  { id: "claude-npm", provider: "claude", kind: "npm", probe: "account", simulation: true },
  {
    id: "codex-npm",
    provider: "codex",
    kind: "npm",
    probe: "account",
    held: "later Codex releases do not answer a fixture login",
  },
  { id: "codex-npm-current", provider: "codex", kind: "npm", probe: "handshake", simulation: true },
  {
    id: "antigravity-github",
    provider: "antigravity",
    kind: "github-archive",
    probe: "launch",
    simulation: true,
  },
  { id: "opencode-npm", provider: "opencode", kind: "npm", probe: "launch", simulation: true },
];

const PLATFORMS = ["linux-x64", "win32-x64"];
const LINUX = "ubuntu-24.04",
  WINDOWS = "windows-latest";
const REGISTRY = "https://registry.npmjs.org/";

export function installOf(id) {
  const install = INSTALLS.find((each) => each.id === id);
  if (!install)
    throw new Error(
      `unknown install ${id}; choose one of ${INSTALLS.map((each) => each.id).join(", ")}`,
    );
  return install;
}
export const movingInstalls = (provider) =>
  INSTALLS.filter((each) => each.provider === provider && !each.held);
export const pinFiles = ({ kind }) =>
  kind === "npm" ? ["package.json", "package-lock.json"] : ["pin.json"];

function npmPin(platforms, name, manifest, lock) {
  const version = manifest.dependencies?.[name];
  if (!isExactVersion(version))
    throw new Error(`package.json does not name an exact version of ${name}`);
  const { "": root, ...installed } = lock.packages;
  if (
    root.dependencies?.[name] !== version ||
    installed[`node_modules/${name}`]?.version !== version
  )
    throw new Error(`the lock does not hold ${name}@${version}`);
  for (const [path, entry] of Object.entries(installed)) {
    if (!entry.integrity) throw new Error(`${path} has no integrity in the lock`);
    if (!entry.resolved?.startsWith(REGISTRY))
      throw new Error(`${path} does not come from the npm registry`);
  }
  for (const platform of platforms) {
    const [os, cpu] = platform.split("-");
    if (
      !Object.values(installed).some((entry) => entry.os?.includes(os) && entry.cpu?.includes(cpu))
    )
      throw new Error(`the lock has no ${platform} package`);
  }
  return { version };
}

function downloadPin(platforms, { version, artifacts }) {
  if (!isExactVersion(version)) throw new Error("pin.json does not name an exact version");
  for (const platform of platforms) {
    const { url, sha256 } = artifacts[platform] ?? {};
    if (!url) throw new Error(`no download for ${platform}`);
    if (!url.startsWith("https://")) throw new Error(`the ${platform} download is not https`);
    if (!url.includes(version))
      throw new Error(`the ${platform} download does not name version ${version}`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`the ${platform} download has no sha256`);
  }
  return { version, artifacts };
}

export async function readPin(id, pins = PINS) {
  const install = installOf(id);
  const platforms = install.simulation ? [...PLATFORMS, "darwin-arm64", "darwin-x64"] : PLATFORMS;
  const files = await Promise.all(
    pinFiles(install).map(async (file) => JSON.parse(await readFile(join(pins, id, file), "utf8"))),
  );
  try {
    return install.kind === "npm"
      ? npmPin(platforms, PROVIDERS[install.provider].package, ...files)
      : downloadPin(platforms, ...files);
  } catch (error) {
    throw new Error(`pin ${id}: ${error.message}`, { cause: error });
  }
}

// `native` and `handshakeOnly` are NATIVE_CLI and NATIVE_CLI_HANDSHAKE_ONLY of `npm run test:native`.
const accountCheck = ({ provider, probe }) => ({
  native: probe === "launch" ? "" : provider,
  handshakeOnly: probe === "handshake" ? "1" : "",
});

export const nativeLanes = () =>
  [LINUX, WINDOWS].flatMap((os) =>
    INSTALLS.filter(({ probe }) => probe !== "launch").map((install) => ({
      id: install.id,
      provider: install.provider,
      os,
      ...accountCheck(install),
    })),
  );

export const simulationInstalls = () =>
  INSTALLS.filter(({ simulation }) => simulation).map(({ id, provider }) => ({ id, provider }));

export function updateLanes(provider, paseoVersions) {
  const newest = paseoVersions.at(-1);
  const hosts = [...new Set([paseoVersions[0], newest])]
    .map((paseo) => ({ os: LINUX, paseo }))
    .concat({ os: WINDOWS, paseo: newest });
  return movingInstalls(provider).flatMap((install) =>
    hosts.map(({ os, paseo }) => ({
      name: `validate (${install.id}, ${os}, Paseo ${paseo})`,
      id: install.id,
      provider,
      os,
      paseo,
      ...accountCheck(install),
    })),
  );
}

if (import.meta.main) {
  for (const { id } of INSTALLS) await readPin(id);
  console.log(
    `native=${JSON.stringify(nativeLanes())}\nsimulation=${JSON.stringify(simulationInstalls())}`,
  );
}

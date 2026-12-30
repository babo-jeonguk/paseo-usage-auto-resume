// Installs one pinned provider CLI into a folder of its own: --id <install> --root <folder> [--github].
// `cliPath` is the native executable; `launcher` is what a user's shell starts, which for npm on Windows is a .cmd file.
// --github gives later workflow steps `cli-path` and `version`, puts the launcher on PATH and turns the updater off.
import { exec, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs, promisify } from "node:util";
import { claimRoot, sandboxEnv } from "../../e2e/support/sandbox.mjs";
import { installOf, pinFiles, PINS, PROVIDERS, readPin } from "./catalog.mjs";

const windows = process.platform === "win32";
const run = promisify(execFile),
  shell = promisify(exec);
const DOWNLOAD_TIMEOUT_MS = 600_000,
  INSTALL_TIMEOUT_MS = 600_000,
  START_TIMEOUT_MS = 180_000;

// Git for Windows puts a tar on PATH that cannot read a zip; the one Windows ships can.
export const tarCommand = () =>
  windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";

async function sha256Of(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function download({ url, sha256 }, path, fetch) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const hash = createHash("sha256");
  await pipeline(
    Readable.fromWeb(response.body),
    new Transform({
      transform(chunk, _, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(path),
  );
  const actual = hash.digest("hex");
  if (actual !== sha256) throw new Error(`${url} has sha256 ${actual}, not the pinned ${sha256}`);
}

async function nativeExecutable(modules, { folder, file }) {
  const names = await readdir(join(modules, folder), { recursive: true });
  const found = names.filter((name) => basename(name) === file);
  if (found.length !== 1)
    throw new Error(`${folder} holds ${found.length} files named ${file}, not one`);
  return join(modules, folder, found[0]);
}

const INSTALLERS = {
  async npm({ id, command, native, platform, root, env, pins }) {
    const cwd = join(root, "npm");
    await mkdir(cwd);
    for (const file of pinFiles(installOf(id)))
      await copyFile(join(pins, id, file), join(cwd, file));
    await shell("npm ci --no-audit --no-fund", { cwd, env, timeout: INSTALL_TIMEOUT_MS });
    const modules = join(cwd, "node_modules");
    return {
      cliPath: await nativeExecutable(modules, native(platform)),
      launcher: join(modules, ".bin", windows ? `${command}.cmd` : command),
    };
  },
  // Runs the pinned release's own `install`, which is what the script at claude.ai/install.sh does after its download.
  async "claude-native"({ version, artifact, root, env, fetch }) {
    const name = windows ? "claude.exe" : "claude";
    const file = join(root, name);
    await download(artifact, file, fetch);
    await chmod(file, 0o755);
    await run(file, ["install", version], { cwd: root, env, timeout: INSTALL_TIMEOUT_MS });
    // Windows can hold a program's file for a moment after it exits. Node retries only a recursive removal.
    await rm(file, { recursive: true, maxRetries: 12, retryDelay: 400 });
    const launcher = join(windows ? env.USERPROFILE : env.HOME, ".local", "bin", name);
    const installed = await sha256Of(await realpath(launcher));
    if (installed !== artifact.sha256)
      throw new Error(`${launcher} has sha256 ${installed}, not the pinned ${artifact.sha256}`);
    return { cliPath: launcher, launcher };
  },
  // The Antigravity archive holds one file, `antigravity`, which its own installer names `agy`.
  async "github-archive"({ command, artifact, root, env, fetch }) {
    const suffix = windows ? ".exe" : "";
    const bin = join(root, "bin");
    await mkdir(bin);
    await download(artifact, join(root, "archive"), fetch);
    await run(tarCommand(), ["-xf", "../archive", `antigravity${suffix}`], {
      cwd: bin,
      env,
      timeout: INSTALL_TIMEOUT_MS,
    });
    await rm(join(root, "archive"));
    const cliPath = join(bin, `${command}${suffix}`);
    await rename(join(bin, `antigravity${suffix}`), cliPath);
    return { cliPath, launcher: cliPath };
  },
};

async function reportedVersion(path, options) {
  const { stdout } = /\.cmd$/.test(path)
    ? await shell(`"${path}" --version`, options)
    : await run(path, ["--version"], options);
  return /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0];
}

export async function installCli({
  id,
  root,
  platform = `${process.platform}-${process.arch}`,
  pins = PINS,
  fetch = globalThis.fetch,
}) {
  const { provider, kind } = installOf(id);
  const { command, native, selfUpdate } = PROVIDERS[provider];
  const { version, artifacts } = await readPin(id, pins);
  const artifact = artifacts?.[platform];
  if (artifacts && !artifact) throw new Error(`${id} has no pinned download for ${platform}`);
  root = resolve(root);
  await claimRoot(root);
  const env = { ...sandboxEnv({ root }), ...selfUpdate };
  for (const dir of ["home", "profile", "tmp"]) await mkdir(join(root, dir), { recursive: true });
  const { cliPath, launcher } = await INSTALLERS[kind]({
    id,
    command,
    native,
    version,
    artifact,
    platform,
    root,
    env,
    pins,
    fetch,
  });
  for (const path of new Set([launcher, cliPath])) {
    const reported = await reportedVersion(path, { cwd: root, env, timeout: START_TIMEOUT_MS });
    if (reported !== version)
      throw new Error(
        `${id} is pinned to ${version} but ${basename(path)} reports ${reported ?? "no version"}`,
      );
  }
  return {
    id,
    provider,
    version,
    cliPath,
    launcher,
    sha256: await sha256Of(await realpath(cliPath)),
    selfUpdate,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { id: { type: "string" }, root: { type: "string" }, github: { type: "boolean" } },
  });
  if (!values.id || !values.root)
    throw new Error(
      "usage: node tests/providers/install.mjs --id <install> --root <folder> [--github]",
    );
  const cli = await installCli(values);
  console.log(JSON.stringify(cli, null, 2));
  if (values.github) {
    const lines = (entries) => entries.map(([name, value]) => `${name}=${value}\n`).join("");
    await appendFile(
      process.env.GITHUB_OUTPUT,
      lines([
        ["cli-path", cli.cliPath],
        ["version", cli.version],
      ]),
    );
    await appendFile(process.env.GITHUB_ENV, lines(Object.entries(cli.selfUpdate)));
    await appendFile(process.env.GITHUB_PATH, `${dirname(cli.launcher)}\n`);
  }
}

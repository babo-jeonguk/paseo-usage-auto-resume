import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

const MARK = ".uar-e2e-run";
// Everything the daemon starts inherits this variable, which is what proves that a process belongs to the run.
export const RUN_ID = "UAR_E2E_RUN";

// The run directory is deleted first, so a mistyped --root must not reach a folder the harness did not make.
export async function claimRoot(root) {
  const entries = await readdir(root).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length && !entries.includes(MARK))
    throw new Error(`${root} was not made by an earlier run; choose an empty or new directory`);
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await writeFile(join(root, MARK), "");
}

// Windows needs these to launch processes. Without PSModulePath, module discovery in a fresh profile can take longer
// than Paseo's terminal worker waits.
const WINDOWS_NAMES = [
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "SystemDrive",
  "USERNAME",
  "COMPUTERNAME",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "PSModulePath",
];

export function sandboxEnv({
  root,
  extraPath = [],
  platform = process.platform,
  host = process.env,
}) {
  const profile = join(root, "profile"),
    temp = join(root, "tmp"),
    nodeDir = dirname(process.execPath);
  if (platform !== "win32")
    return {
      HOME: join(root, "home"),
      TMPDIR: temp,
      PATH: [nodeDir, ...extraPath, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    };
  const sys = host.SystemRoot;
  return {
    ...Object.fromEntries(
      WINDOWS_NAMES.filter((name) => host[name]).map((name) => [name, host[name]]),
    ),
    TEMP: temp,
    TMP: temp,
    USERPROFILE: profile,
    APPDATA: join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: join(profile, "AppData", "Local"),
    PATH: [
      nodeDir,
      ...extraPath,
      `${sys}\\System32`,
      sys,
      `${sys}\\System32\\WindowsPowerShell\\v1.0`,
    ].join(";"),
  };
}

export async function makeSandbox(root, extraPath) {
  await claimRoot(root);
  const env = { ...sandboxEnv({ root, extraPath }), [RUN_ID]: randomUUID() };
  for (const dir of ["paseo", "profile", "work", "home", "tmp"])
    await mkdir(join(root, dir), { recursive: true });
  const files = {
    usage: "usage.json",
    modelControl: "model.json",
    modelLog: "model.jsonl",
    proxyLog: "proxy.log",
    daemonLog: "daemon.log",
    sending: "sending",
  };
  for (const [key, name] of Object.entries(files)) files[key] = join(root, name);
  for (const path of [files.usage, files.modelControl]) await writeFile(path, "{}");
  for (const path of [files.modelLog, files.proxyLog, files.daemonLog])
    if (!existsSync(path)) await writeFile(path, "");
  return { root, home: join(root, "paseo"), work: join(root, "work"), env, files };
}

export const pathEntries = (value) => (value ?? "").split(delimiter).filter(Boolean);

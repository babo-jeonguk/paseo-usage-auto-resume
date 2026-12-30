// What the check lanes install: the root package pins one Paseo SDK, and a patch in sdk-locks/ turns its package files
// into the complete lock of each other version. A lane applies its patch and runs `npm ci`, so the commit alone decides
// what it installs. `matrix` runs before any package is installed, so this file imports none.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { isExactStableVersion, paseoPackages } from "../simulation/paseo-versions.mjs";
import { placement } from "./placement.mjs";
import { writeEvidence } from "./evidence.mjs";

const plugin = fileURLToPath(new URL("../..", import.meta.url));
const LOCKS = "tests/ci/sdk-locks";
const PATCH = ".patch";
const INPUTS = ["package.json", "package-lock.json"];
export const SDK_PACKAGES = ["@getpaseo/client", "@getpaseo/plugin", "@getpaseo/protocol"];
// The product, its tests and the SDK share these, so a lane has one copy of each.
const SINGLE = [...SDK_PACKAGES, "@getpaseo/relay", "react", "zod"];
const TOOLS = ["eslint", "typescript", "typescript-eslint"];
const RESOLVE_MS = 5 * 60_000;
const GIT_MS = 30_000;
const OUTPUT_BYTES = 16 * 1024 * 1024;

export class LanesDisagree extends Error {
  name = "LanesDisagree";
  constructor(problems) {
    super(
      `The Paseo pins and the SDK locks disagree:\n${problems.map(({ file, item, wrong }) => `${file}: ${item} ${wrong}`).join("\n")}`,
    );
    this.problems = problems;
  }
}

export class InstalledTreeDiffers extends Error {
  name = "InstalledTreeDiffers";
  constructor(problems) {
    super(
      `The installed packages differ from the lock:\n${problems
        .map(
          ({ location, expected, installed }) =>
            `${location}: expected ${expected ?? "nothing"}, installed ${installed ?? "nothing"}`,
        )
        .join("\n")}`,
    );
    this.problems = problems;
  }
}

export class ManifestChanged extends Error {
  name = "ManifestChanged";
  constructor(version) {
    super(`Locking Paseo SDK ${version} changed package.json beyond the SDK packages`);
    this.version = version;
  }
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const isLock = (name) => name.endsWith(PATCH) && isExactStableVersion(name.slice(0, -PATCH.length));
const difference = (left, right) => [...left].filter((item) => !right.has(item));

export function sdkPins({ packages, aliases, devDependencies }) {
  const problems = [];
  const expected = new Set(
    [...packages].map(([version, alias]) => `${alias} npm:@getpaseo/cli@${version}`),
  );
  const declared = new Set(
    Object.entries(aliases)
      .filter(([, spec]) => spec.startsWith("npm:@getpaseo/cli@"))
      .map((entry) => entry.join(" ")),
  );
  for (const item of difference(expected, declared))
    problems.push({ file: "tests/simulation/package.json", item, wrong: "is missing" });
  for (const item of difference(declared, expected))
    problems.push({ file: "tests/simulation/paseo-versions.mjs", item, wrong: "is missing" });
  const versions = [...packages.keys()];
  for (const item of versions)
    if (!isExactStableVersion(item))
      problems.push({
        file: "tests/simulation/paseo-versions.mjs",
        item,
        wrong: "is not an exact version",
      });
  const root = devDependencies[SDK_PACKAGES[0]];
  for (const item of SDK_PACKAGES)
    if (devDependencies[item] !== root || !versions.includes(root))
      problems.push({
        file: "package.json",
        item,
        wrong: `is pinned to ${devDependencies[item]}: the SDK packages share one tested version`,
      });
  if (problems.length) throw new LanesDisagree(problems);
  return { versions, root, others: versions.filter((version) => version !== root) };
}

const PROFILES = ["pr", "weekly"];

export function lanes(pins, files, profile) {
  if (!PROFILES.includes(profile))
    throw new TypeError(`${profile} is not one of ${PROFILES.join(", ")}`);
  const needed = new Set(pins.others.map((version) => version + PATCH));
  const present = new Set(files);
  const problems = [
    ...difference(needed, present).map((item) => ({
      file: LOCKS,
      item,
      wrong: "is missing: run npm run sdk-locks:generate",
    })),
    ...difference(present, needed).map((item) => ({
      file: LOCKS,
      item,
      wrong: isLock(item)
        ? "is of no tested version: run npm run sdk-locks:generate"
        : "is no SDK lock: move it elsewhere",
    })),
  ];
  if (problems.length) throw new LanesDisagree(problems);
  const { jobs, newest } = placement(pins.versions);
  return jobs.map(({ platform, os, paseo }) => ({
    lane: `sdk-${paseo}-${platform}`,
    os,
    platform,
    "paseo-sdk": paseo,
    bundle: paseo === newest,
    patch: paseo === pins.root ? "" : `${LOCKS}/${paseo}${PATCH}`,
  }));
}

// Every installed package must be the locked one. Optional packages of another platform are in the lock and not
// installed, which is no difference.
export function checkInstalled(version, lock, inventory) {
  const installed = new Map(
    inventory.filter(({ location }) => location !== "").map((item) => [item.location, item]),
  );
  const problems = [];
  const expect = (location, expected) => {
    const found = installed.get(location)?.version ?? null;
    if (found === null || found !== expected)
      problems.push({ location, expected, installed: found });
  };
  for (const location of installed.keys())
    expect(location, lock.packages[location]?.version ?? null);
  for (const name of [...SINGLE, ...TOOLS]) {
    const home = `node_modules/${name}`;
    if (!installed.has(home)) expect(home, lock.packages[home]?.version ?? null);
    else if (SDK_PACKAGES.includes(name) && lock.packages[home]?.version !== version)
      expect(home, version);
  }
  for (const [location, { name, version: copy }] of installed)
    if (SINGLE.includes(name) && location !== `node_modules/${name}`)
      problems.push({ location, expected: null, installed: copy });
  if (problems.length) throw new InstalledTreeDiffers(problems);
  return [...SINGLE, ...TOOLS].map(
    (name) => `${name}@${installed.get(`node_modules/${name}`).version}`,
  );
}

const readPins = async () =>
  sdkPins({
    packages: paseoPackages,
    aliases: (await readJson(join(plugin, "tests/simulation/package.json"))).dependencies,
    devDependencies: (await readJson(join(plugin, "package.json"))).devDependencies,
  });
const lockFiles = () => readdir(join(plugin, LOCKS));
export const plannedLanes = async (profile) => lanes(await readPins(), await lockFiles(), profile);

async function resolvePatch(npm, version) {
  const folder = await mkdtemp(join(tmpdir(), "usage-sdk-lock-"));
  try {
    const run = async (command, args, timeout, env) =>
      (
        await promisify(execFile)(command, args, {
          cwd: folder,
          env,
          timeout,
          maxBuffer: OUTPUT_BYTES,
          windowsHide: true,
        })
      ).stdout;
    const git = (...args) => run("git", ["-c", "core.autocrlf=false", ...args], GIT_MS);
    for (const name of INPUTS) await copyFile(join(plugin, name), join(folder, name));
    await git("init", "-q");
    await git("add", "-f", "--", ...INPUTS);
    const expected = await readJson(join(folder, "package.json"));
    // npm would hold on to the exact zod that the locked SDK packages ask for, and an older SDK asks for another one.
    const lock = await readJson(join(folder, "package-lock.json"));
    for (const location of Object.keys(lock.packages))
      if (location.startsWith("node_modules/@getpaseo/")) delete lock.packages[location];
    await writeFile(join(folder, "package-lock.json"), JSON.stringify(lock));
    // `npm run` exports the user's allow-scripts setting; npm reads it as a flag and fails.
    const npmEnv = { ...process.env };
    delete npmEnv.npm_config_allow_scripts;
    await run(
      process.execPath,
      [
        npm,
        "install",
        "--package-lock-only",
        "--save-dev",
        "--save-exact",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        ...SDK_PACKAGES.map((name) => `${name}@${version}`),
      ],
      RESOLVE_MS,
      npmEnv,
    );
    for (const name of SDK_PACKAGES) expected.devDependencies[name] = version;
    if (!isDeepStrictEqual(await readJson(join(folder, "package.json")), expected))
      throw new ManifestChanged(version);
    // With more context, the plugin's own version, two lines above the SDK packages in the lock, would make every
    // release rewrite every patch.
    return await git(
      "diff",
      "--unified=1",
      "--no-ext-diff",
      "--no-color",
      "--no-renames",
      "--full-index",
      "--diff-algorithm=myers",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--",
      ...INPUTS,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const commands = {
  async matrix(profile) {
    console.log(`checks=${JSON.stringify({ include: await plannedLanes(profile) })}`);
  },
  async installed(lane, version, inventory) {
    const lock = await readFile(join(plugin, "package-lock.json"), "utf8");
    const packages = checkInstalled(version, JSON.parse(lock), await readJson(inventory));
    await writeEvidence({
      lane,
      paseo: [version],
      details: { lockSha256: createHash("sha256").update(lock).digest("hex"), packages },
    });
    console.log(
      `Paseo SDK ${version} on ${process.platform}: every installed package is the locked one\n${packages.join("\n")}`,
    );
  },
  async generate() {
    const { npm_execpath: npm } = process.env;
    if (npm === undefined) throw new TypeError("Run through npm run sdk-locks:generate");
    const patches = new Map();
    for (const version of (await readPins()).others)
      patches.set(version + PATCH, await resolvePatch(npm, version));
    for (const [name, patch] of patches) await writeFile(join(plugin, LOCKS, name), patch);
    for (const name of await lockFiles())
      if (isLock(name) && !patches.has(name)) await rm(join(plugin, LOCKS, name));
    console.log([...patches.keys()].map((name) => `${LOCKS}/${name}`).join("\n"));
  },
};
if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, name ?? "") || args.length !== commands[name].length) {
    console.error(
      "usage: node tests/ci/sdk-locks.mjs matrix pr|weekly | installed <lane> <version> <inventory.json> | generate",
    );
    process.exitCode = 2;
  } else await commands[name](...args);
}

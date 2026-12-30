import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { paseoPackages } from "../simulation/paseo-versions.mjs";
import {
  InstalledTreeDiffers,
  LanesDisagree,
  SDK_PACKAGES,
  checkInstalled,
  lanes,
  sdkPins,
} from "./sdk-locks.mjs";

const plugin = fileURLToPath(new URL("../..", import.meta.url));
const LOCKS = "tests/ci/sdk-locks";
const exec = promisify(execFile);
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const manifest = await readJson(join(plugin, "package.json"));
const root = manifest.devDependencies[SDK_PACKAGES[0]];
const others = [...paseoPackages.keys()].filter((version) => version !== root);
const patches = others.map((version) => `${version}.patch`);
const sdk = (version) => Object.fromEntries(SDK_PACKAGES.map((name) => [name, version]));

async function rootFiles(t, edit = () => {}) {
  const folder = await mkdtemp(join(tmpdir(), "usage-sdk-locks-"));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  const files = {
    manifest: await readJson(join(plugin, "package.json")),
    lock: await readJson(join(plugin, "package-lock.json")),
  };
  edit(files);
  await writeFile(join(folder, "package.json"), `${JSON.stringify(files.manifest, null, 2)}\n`);
  await writeFile(join(folder, "package-lock.json"), `${JSON.stringify(files.lock, null, 2)}\n`);
  const current = async () => ({
    manifest: await readJson(join(folder, "package.json")),
    lock: await readJson(join(folder, "package-lock.json")),
  });
  const apply = (from, patch, ...options) =>
    exec(
      "git",
      ["-c", "core.autocrlf=false", "apply", ...options, "--", join(from, LOCKS, patch)],
      { cwd: folder, timeout: 15_000 },
    );
  return { folder, files, current, apply };
}

const laterEdits = [
  ["the commit as it is", () => {}],
  [
    "a release",
    ({ manifest, lock }) => {
      manifest.version = lock.version = lock.packages[""].version = "99.0.0";
    },
  ],
  [
    "a lint upgrade",
    ({ manifest, lock }) => {
      manifest.devDependencies.eslint = lock.packages[""].devDependencies.eslint = "^99.0.0";
      lock.packages["node_modules/eslint"].version = "99.0.0";
    },
  ],
];
for (const patch of patches)
  for (const [name, edit] of laterEdits)
    test(`${patch} turns the root package into its SDK's lock and keeps the rest: ${name}`, async (t) => {
      const { files, current, apply } = await rootFiles(t, edit);
      const version = patch.replace(/\.patch$/, "");
      await apply(plugin, patch);
      const { manifest: locked, lock } = await current();
      assert.deepEqual(locked, {
        ...files.manifest,
        devDependencies: { ...files.manifest.devDependencies, ...sdk(version) },
      });
      assert.deepEqual(lock.packages[""].devDependencies, locked.devDependencies);
      for (const name of SDK_PACKAGES)
        assert.equal(lock.packages[`node_modules/${name}`].version, version);
      assert.deepEqual(
        lock.packages["node_modules/eslint"],
        files.lock.packages["node_modules/eslint"],
      );
      assert.equal(lock.version, files.lock.version);
    });

test("a patch made for another root SDK is refused and changes nothing", async (t) => {
  const { files, current, apply } = await rootFiles(t, ({ manifest, lock }) => {
    for (const name of SDK_PACKAGES)
      manifest.devDependencies[name] = lock.packages[""].devDependencies[name] = `${root}9`;
  });
  for (const patch of patches) await assert.rejects(apply(plugin, patch), { code: 1 });
  assert.deepEqual(await current(), files);
});

const pins = {
  versions: ["0.9.0", "0.16.2", "0.10.1"],
  root: "0.16.2",
  others: ["0.9.0", "0.10.1"],
};
const lane = (platform, os, version, patched = true) => ({
  lane: `sdk-${version}-${platform}`,
  os,
  platform,
  "paseo-sdk": version,
  bundle: version === "0.16.2",
  patch: patched ? `${LOCKS}/${version}.patch` : "",
});
const everyVersion = [
  lane("linux", "ubuntu-24.04", "0.9.0"),
  lane("win32", "windows-latest", "0.9.0"),
  lane("linux", "ubuntu-24.04", "0.16.2", false),
  lane("win32", "windows-latest", "0.16.2", false),
  lane("linux", "ubuntu-24.04", "0.10.1"),
  lane("win32", "windows-latest", "0.10.1"),
];

const newestOnMacos = lane("darwin", "macos-latest", "0.16.2", false);

test("a pull request runs every version on Linux and Windows, and the newest on macOS", () => {
  assert.deepEqual(lanes(pins, ["0.9.0.patch", "0.10.1.patch"], "pr"), [
    ...everyVersion,
    newestOnMacos,
  ]);
});

test("the weekly run checks every version on Linux and Windows", () => {
  assert.deepEqual(lanes(pins, ["0.9.0.patch", "0.10.1.patch"], "weekly"), [
    ...everyVersion,
    newestOnMacos,
  ]);
});

test("an unknown profile is refused", () => {
  assert.throws(() => lanes(pins, ["0.9.0.patch", "0.10.1.patch"], "nightly"), TypeError);
});

const naming = (type, field, items) => (error) => {
  assert.ok(error instanceof type, String(error));
  assert.deepEqual(
    error.problems.map((problem) => problem[field]),
    items,
  );
  return true;
};

test("a missing patch, one of a version no longer tested and a file that is no patch are each named", () => {
  assert.throws(
    () => lanes(pins, ["0.9.0.patch", "0.8.0.patch", "notes.patch"], "weekly"),
    naming(LanesDisagree, "item", ["0.10.1.patch", "0.8.0.patch", "notes.patch"]),
  );
});

test("the committed pins, simulation packages, root SDK and patches agree and start at the supported minimum", async () => {
  const aliases = (await readJson(join(plugin, "tests/simulation/package.json"))).dependencies;
  const found = sdkPins({
    packages: paseoPackages,
    aliases,
    devDependencies: manifest.devDependencies,
  });
  lanes(found, await readdir(join(plugin, LOCKS)), "weekly");
  const { requirements } = await readJson(join(plugin, "paseo-plugin.json"));
  assert.equal(`>=${found.versions[0]}`, requirements.paseo);
});

const packages = new Map([
  ["0.16.2", "cli-a"],
  ["0.17.6", "cli-c"],
]);
const aliases = {
  "cli-a": "npm:@getpaseo/cli@0.16.2",
  "cli-c": "npm:@getpaseo/cli@0.17.6",
  other: "1.0.0",
};
test("the root SDK is the version without a patch", () => {
  assert.deepEqual(sdkPins({ packages, aliases, devDependencies: sdk("0.17.6") }), {
    versions: ["0.16.2", "0.17.6"],
    root: "0.17.6",
    others: ["0.16.2"],
  });
});

for (const [name, change, items] of [
  [
    "an alias of another version",
    { aliases: { ...aliases, "cli-c": "npm:@getpaseo/cli@0.17.5" } },
    ["cli-c npm:@getpaseo/cli@0.17.6", "cli-c npm:@getpaseo/cli@0.17.5"],
  ],
  [
    "a simulation package without a pin",
    { aliases: { ...aliases, "cli-d": "npm:@getpaseo/cli@0.18.0" } },
    ["cli-d npm:@getpaseo/cli@0.18.0"],
  ],
  [
    "a pinned range",
    {
      packages: new Map([...packages, ["0.18.x", "cli-d"]]),
      aliases: { ...aliases, "cli-d": "npm:@getpaseo/cli@0.18.x" },
    },
    ["0.18.x"],
  ],
  [
    "SDK packages of two versions",
    { devDependencies: { ...sdk("0.16.2"), "@getpaseo/plugin": "0.17.6" } },
    ["@getpaseo/plugin"],
  ],
  ["an SDK range", { devDependencies: sdk("^0.16.2") }, SDK_PACKAGES],
  ["an untested SDK", { devDependencies: sdk("0.17.0") }, SDK_PACKAGES],
])
  test(`the pins are refused with ${name}, naming it`, () => {
    assert.throws(
      () => sdkPins({ packages, aliases, devDependencies: sdk("0.16.2"), ...change }),
      naming(LanesDisagree, "item", items),
    );
  });

function installedTree() {
  const names = [
    ...SDK_PACKAGES,
    "@getpaseo/relay",
    "react",
    "zod",
    "eslint",
    "typescript",
    "typescript-eslint",
  ];
  const lock = {
    packages: {
      "": {},
      ...Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: "0.17.6" }])),
      "node_modules/fsevents": { version: "2.3.3", optional: true },
    },
  };
  const inventory = [
    { name: "plugin", version: "1.0.0", location: "" },
    ...names.map((name) => ({ name, version: "0.17.6", location: `node_modules/${name}` })),
  ];
  return { lock, inventory };
}

test("an installed tree passes without the optional packages of another platform", () => {
  const { lock, inventory } = installedTree();
  const reported = checkInstalled("0.17.6", lock, inventory);
  for (const name of ["@getpaseo/client", "zod", "eslint"])
    assert.ok(reported.includes(`${name}@0.17.6`), name);
});

for (const [name, change, location] of [
  [
    "a package at another version",
    (tree) => {
      tree.inventory.at(-1).version = "0.17.7";
    },
    "node_modules/typescript-eslint",
  ],
  [
    "a package the lock does not hold",
    (tree) => {
      tree.inventory.push({ name: "extra", version: "1.0.0", location: "node_modules/extra" });
    },
    "node_modules/extra",
  ],
  [
    "a second zod",
    (tree) => {
      tree.lock.packages["node_modules/eslint/node_modules/zod"] = { version: "3.0.0" };
      tree.inventory.push({
        name: "zod",
        version: "3.0.0",
        location: "node_modules/eslint/node_modules/zod",
      });
    },
    "node_modules/eslint/node_modules/zod",
  ],
  [
    "no react",
    (tree) => {
      tree.inventory = tree.inventory.filter((item) => item.name !== "react");
    },
    "node_modules/react",
  ],
  [
    "no eslint",
    (tree) => {
      tree.inventory = tree.inventory.filter((item) => item.name !== "eslint");
    },
    "node_modules/eslint",
  ],
])
  test(`an installed tree with ${name} is refused, naming it`, () => {
    const tree = installedTree();
    change(tree);
    assert.throws(
      () => checkInstalled("0.17.6", tree.lock, tree.inventory),
      naming(InstalledTreeDiffers, "location", [location]),
    );
  });

test("the lock of another SDK is refused even when it is installed as locked", () => {
  const { lock, inventory } = installedTree();
  assert.throws(
    () => checkInstalled("0.18.2", lock, inventory),
    naming(
      InstalledTreeDiffers,
      "location",
      SDK_PACKAGES.map((name) => `node_modules/${name}`),
    ),
  );
});

async function generatorFixture(t, edit) {
  const files = await rootFiles(t, edit);
  const { folder } = files;
  for (const path of [
    "tests/ci/sdk-locks.mjs",
    "tests/ci/placement.mjs",
    "tests/ci/evidence.mjs",
    "tests/simulation/paseo-versions.mjs",
    "tests/simulation/package.json",
  ]) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await copyFile(join(plugin, path), join(folder, path));
  }
  await mkdir(join(folder, LOCKS));
  const present = {
    "0.1.0.patch": "old\n",
    [patches[0]]: "stale\n",
    "notes.patch": "a note\n",
    "README.md": "a text\n",
  };
  for (const [name, text] of Object.entries(present))
    await writeFile(join(folder, LOCKS, name), text);
  const locks = async () => {
    const texts = [];
    for (const name of await readdir(join(folder, LOCKS)))
      texts.push([name, await readFile(join(folder, LOCKS, name), "utf8")]);
    return Object.fromEntries(texts);
  };
  const run = () =>
    exec(process.execPath, [join(folder, "tests/ci/sdk-locks.mjs"), "generate"], {
      cwd: folder,
      timeout: 40_000,
      env: {
        ...process.env,
        npm_execpath: fileURLToPath(new URL("./fake-lock-npm.mjs", import.meta.url)),
        npm_config_allow_scripts: "esbuild",
        npm_config_registry: "https://registry.test",
      },
    });
  return { ...files, present, locks, run };
}

test("generating writes an applicable patch per other version, drops outdated ones and keeps every other file", async (t) => {
  const { folder, files, current, apply, present, locks, run } = await generatorFixture(t);
  await run();
  assert.deepEqual(await current(), files);
  const written = await locks();
  assert.deepEqual(Object.keys(written).sort(), [...patches, "README.md", "notes.patch"].sort());
  for (const name of ["README.md", "notes.patch"]) assert.equal(written[name], present[name]);
  for (const version of others) {
    await apply(folder, `${version}.patch`);
    const { manifest: locked, lock } = await current();
    for (const name of SDK_PACKAGES) {
      assert.equal(locked.devDependencies[name], version);
      assert.equal(lock.packages[`node_modules/${name}`].version, version);
    }
    await apply(folder, `${version}.patch`, "--reverse");
  }
  assert.deepEqual(await current(), files);
});

test("generating changes no file when npm changes another package of one version's manifest", async (t) => {
  const { files, current, present, locks, run } = await generatorFixture(t, ({ manifest }) => {
    manifest.fakeNpmAlsoPins = { [others.at(-1)]: { tsx: "99.0.0" } };
  });
  await assert.rejects(run(), { code: 1 });
  assert.deepEqual(await locks(), present);
  assert.deepEqual(await current(), files);
});

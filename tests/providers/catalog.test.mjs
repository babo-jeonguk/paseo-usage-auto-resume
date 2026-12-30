import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  INSTALLS,
  nativeLanes,
  PINS,
  PROVIDERS,
  readPin,
  simulationInstalls,
  updateLanes,
} from "./catalog.mjs";

async function edited(t, id, file, change) {
  const pins = await mkdtemp(join(tmpdir(), "uar-pins-"));
  t.after(() => rm(pins, { recursive: true, force: true }));
  await cp(join(PINS, id), join(pins, id), { recursive: true });
  const path = join(pins, id, file);
  const value = JSON.parse(await readFile(path, "utf8"));
  change(value);
  await writeFile(path, JSON.stringify(value));
  return readPin(id, pins);
}

test("every install names one exact release and a digest for each platform it runs on", async () => {
  for (const { id } of INSTALLS) assert.match((await readPin(id)).version, /^\d+\.\d+\.\d+$/, id);
});

test("installs of one provider that are not held back pin the same release", async () => {
  for (const provider of Object.keys(PROVIDERS)) {
    const versions = await Promise.all(
      INSTALLS.filter((each) => each.provider === provider && !each.held).map(
        async ({ id }) => (await readPin(id)).version,
      ),
    );
    assert.equal(new Set(versions).size, 1, provider);
  }
});

test("an npm pin that npm could resolve differently is refused", async (t) => {
  const name = "@openai/codex";
  await assert.rejects(
    edited(t, "codex-npm", "package.json", (value) => {
      value.dependencies[name] = `^${value.dependencies[name]}`;
    }),
    /exact version/,
  );
  await assert.rejects(
    edited(t, "codex-npm", "package.json", (value) => {
      value.dependencies[name] = "0.0.1";
    }),
    /lock/,
  );
  await assert.rejects(
    edited(t, "codex-npm", "package-lock.json", (value) => {
      delete value.packages[`node_modules/${name}`].integrity;
    }),
    /integrity/,
  );
  await assert.rejects(
    edited(t, "codex-npm", "package-lock.json", (value) => {
      value.packages[`node_modules/${name}`].resolved = "https://example.test/codex.tgz";
    }),
    /registry/,
  );
  await assert.rejects(
    edited(t, "codex-npm", "package-lock.json", (value) => {
      delete value.packages["node_modules/@openai/codex-win32-x64"];
    }),
    /win32-x64/,
  );
});

test("a downloaded pin without a digest or a versioned https address is refused", async (t) => {
  await assert.rejects(
    edited(t, "antigravity-github", "pin.json", (value) => {
      delete value.artifacts["darwin-arm64"];
    }),
    /darwin-arm64/,
  );
  const at = (change) => (value) => change(value.artifacts["linux-x64"]);
  await assert.rejects(
    edited(
      t,
      "antigravity-github",
      "pin.json",
      at((file) => {
        file.sha256 = "abc";
      }),
    ),
    /sha256/,
  );
  await assert.rejects(
    edited(
      t,
      "antigravity-github",
      "pin.json",
      at((file) => {
        file.url = file.url.replace("https:", "http:");
      }),
    ),
    /https/,
  );
  await assert.rejects(
    edited(
      t,
      "antigravity-github",
      "pin.json",
      at((file) => {
        file.url = "https://example.test/latest/agy.tar.gz";
      }),
    ),
    /version/,
  );
  await assert.rejects(
    edited(t, "antigravity-github", "pin.json", (value) => {
      delete value.artifacts["win32-x64"];
    }),
    /win32-x64/,
  );
});

test("the account check keeps Claude native and npm and the Codex that answers a fixture login, on both systems", () => {
  const lanes = nativeLanes();
  for (const os of ["ubuntu-24.04", "windows-latest"]) {
    const here = lanes.filter((lane) => lane.os === os);
    assert.deepEqual(
      here.filter((lane) => lane.handshakeOnly === "").map((lane) => lane.id),
      ["claude-native", "claude-npm", "codex-npm"],
      os,
    );
    assert.deepEqual(
      here.filter((lane) => lane.handshakeOnly === "1").map((lane) => lane.id),
      ["codex-npm-current"],
      os,
    );
  }
  assert.deepEqual(
    [...new Set(lanes.map((lane) => lane.native))],
    ["claude", "codex"],
    "the account check knows no other CLI",
  );
});

test("each provider has one install for simulations", () => {
  assert.deepEqual(
    simulationInstalls().map(({ provider }) => provider),
    ["claude", "codex", "antigravity", "opencode"],
  );
});

test("an update is checked at both ends of the Paseo range on Linux and at the newest on Windows, for every install it changes", () => {
  const lanes = updateLanes("codex", ["0.16.0", "0.17.6", "0.22.4"]);
  assert.deepEqual(
    lanes.map(({ id, os, paseo }) => [id, os, paseo]),
    [
      ["codex-npm-current", "ubuntu-24.04", "0.16.0"],
      ["codex-npm-current", "ubuntu-24.04", "0.22.4"],
      ["codex-npm-current", "windows-latest", "0.22.4"],
    ],
  );
  assert.deepEqual(
    [...new Set(updateLanes("claude", ["0.16.0", "0.22.4"]).map(({ id }) => id))],
    ["claude-native", "claude-npm"],
  );
  const names = Object.keys(PROVIDERS)
    .flatMap((provider) => updateLanes(provider, ["0.16.0", "0.22.4"]))
    .map(({ name }) => name);
  assert.equal(new Set(names).size, names.length, "a job is found again by its name");
});

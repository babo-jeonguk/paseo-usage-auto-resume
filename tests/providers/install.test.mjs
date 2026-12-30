import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, before, test } from "node:test";
import { installCli, tarCommand } from "./install.mjs";

const platform = `${process.platform}-${process.arch}`;
const windows = process.platform === "win32";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
let folder, archive, executable;

// The stand-in CLI prints this Node's version. Windows starts only a real executable, so there it is Node itself.
before(async () => {
  folder = await mkdtemp(join(tmpdir(), "uar install "));
  const name = windows ? "antigravity.exe" : "antigravity";
  if (windows) await copyFile(process.execPath, join(folder, name));
  else {
    await writeFile(join(folder, name), `#!/bin/sh\necho v${process.versions.node}\n`);
    await chmod(join(folder, name), 0o755);
  }
  executable = digest(await readFile(join(folder, name)));
  execFileSync(tarCommand(), ["-cf", "cli.tar", name], { cwd: folder });
  archive = await readFile(join(folder, "cli.tar"));
});
after(() => rm(folder, { recursive: true, force: true }));

async function attempt(
  name,
  { version = process.versions.node, sha256 = digest(archive), on = platform } = {},
) {
  const pins = join(folder, name, "pins"),
    root = join(folder, name, "root");
  const url = `https://example.test/${version}/cli.tar`;
  const other = { url, sha256: "0".repeat(64) };
  await mkdir(join(pins, "antigravity-github"), { recursive: true });
  await writeFile(
    join(pins, "antigravity-github", "pin.json"),
    JSON.stringify({
      version,
      artifacts: {
        "linux-x64": other,
        "win32-x64": other,
        "darwin-arm64": other,
        "darwin-x64": other,
        [platform]: { url, sha256 },
      },
    }),
  );
  const asked = [];
  const fetch = async (address) => {
    asked.push(address);
    return new Response(archive);
  };
  return {
    root,
    asked,
    url,
    install: () => installCli({ id: "antigravity-github", root, pins, fetch, platform: on }),
  };
}

test("a verified download becomes an absolute executable of the pinned release", async () => {
  const { install, asked, url, root } = await attempt("good");
  const cli = await install();
  assert.deepEqual(asked, [url]);
  assert.ok(isAbsolute(cli.cliPath) && cli.cliPath.startsWith(root), cli.cliPath);
  assert.match(cli.cliPath, windows ? /agy\.exe$/ : /agy$/);
  assert.equal(cli.version, process.versions.node);
  assert.equal(cli.sha256, executable);
  assert.equal(
    execFileSync(cli.cliPath, ["--version"], { encoding: "utf8" }).trim(),
    `v${process.versions.node}`,
  );
});

test("a download with another digest is never unpacked", async () => {
  const { install, root } = await attempt("changed", { sha256: "f".repeat(64) });
  await assert.rejects(install(), /sha256/);
  assert.deepEqual(
    (await readdir(root, { recursive: true })).filter((name) => /cli|agy|antigravity/.test(name)),
    [],
  );
});

test("an executable that reports another release is refused", async () => {
  const { install } = await attempt("other", { version: "0.0.1" });
  await assert.rejects(install(), /0\.0\.1/);
});

test("a platform without a pin is refused before anything is downloaded", async () => {
  const { install, asked } = await attempt("elsewhere", { on: "sunos-x64" });
  await assert.rejects(install(), /sunos-x64/);
  assert.deepEqual(asked, []);
});

test("a folder that holds someone's files is left alone", async () => {
  const { install, root } = await attempt("used");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "keep.txt"), "mine");
  await assert.rejects(install(), /not made by an earlier run/);
  assert.equal(await readFile(join(root, "keep.txt"), "utf8"), "mine");
});

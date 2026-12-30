import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { paseoHost } from "../../e2e/support/daemon.mjs";
import { refuseShallowSource } from "../../e2e/support/source.mjs";

const run = promisify(execFile);

// A two-commit repository and a clone that holds only the last of them.
async function repositories(t) {
  const dir = await mkdtemp(join(tmpdir(), "uar-source-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const full = join(dir, "full"),
    shallow = join(dir, "shallow");
  await run("git", ["init", "-q", full]);
  for (const text of ["one", "two"])
    await run("git", [
      "-C",
      full,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      text,
    ]);
  await run("git", ["clone", "-q", "--depth", "1", pathToFileURL(full).href, shallow]);
  return { dir, full: pathToFileURL(full).href, shallow: pathToFileURL(shallow).href };
}

test("only a local source without its complete history is refused, with the way to complete it", async (t) => {
  const { full, shallow } = await repositories(t);
  assert.throws(() => refuseShallowSource(shallow), /git fetch --unshallow/);
  for (const source of [full, "git:babo-jeonguk/paseo-usage-auto-resume"])
    refuseShallowSource(source);
});

test("an end-to-end run refuses such a source before it touches its run directory", async (t) => {
  const { dir, shallow } = await repositories(t),
    root = join(dir, "root");
  const e2e = fileURLToPath(new URL("../../e2e/e2e.mjs", import.meta.url));
  await assert.rejects(
    run(process.execPath, [e2e, "--root", root, "--out", join(dir, "out"), "--source", shallow]),
    /git fetch --unshallow/,
  );
  assert.deepEqual((await readdir(dir)).sort(), ["full", "shallow"]);
});

test("no harness hands such a source to Paseo", async (t) => {
  const { dir, full, shallow } = await repositories(t),
    cli = join(dir, "cli");
  const files = {
    "package.json": '{"version":"0.0.0"}',
    "bin/paseo": "console.log(process.argv[4])",
    "node_modules/@getpaseo/client/internal/daemon-client.js": "exports.DaemonClient = class {};",
    "node_modules/@getpaseo/server/daemon-control.js":
      "exports.readLocalCredentialForTarget = () => {};",
    "node_modules/ws/index.js": "",
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(cli, name, ".."), { recursive: true });
    await writeFile(join(cli, name), text);
  }
  const { paseo } = await paseoHost({
    cliDir: cli,
    sandbox: { home: dir, env: process.env, files: {} },
    clientId: "test",
  });
  await assert.rejects(
    paseo("plugin", "install", shallow, "--ref", "main"),
    /git fetch --unshallow/,
  );
  assert.equal((await paseo("plugin", "install", full, "--ref", "main")).trim(), full);
});

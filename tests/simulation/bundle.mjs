// Builds the plugin with every pinned Paseo's own compiler and loads the server bundle with that version's bundle
// evaluator, as installing the plugin does, so a construct one version treats differently fails here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeEvidence } from "../ci/evidence.mjs";
import { paseoPackages } from "./paseo-versions.mjs";

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const SERVER = `${sep}@getpaseo${sep}server${sep}`;

class SimulationPackagesMissing extends Error {
  constructor(alias, cause) {
    super(
      `${alias} is not installed; run \`npm --prefix tests/simulation ci --ignore-scripts\` in the plugin first`,
      { cause },
    );
    this.name = "SimulationPackagesMissing";
  }
}

// Resolved from the CLI's own modules, since npm may hoist one version's server next to the others. Both must be
// `version`, so a stale install or a mismatched alias cannot pass under another version's name.
function serverOf(alias, version) {
  let cli;
  try {
    cli = require.resolve(`${alias}/package.json`);
  } catch (error) {
    if (error?.code === "MODULE_NOT_FOUND") throw new SimulationPackagesMissing(alias, error);
    throw error;
  }
  const control = createRequire(cli).resolve("@getpaseo/server/daemon-control");
  const server = control.slice(0, control.lastIndexOf(SERVER) + SERVER.length);
  for (const pkg of [cli, join(server, "package.json")])
    assert.equal(
      JSON.parse(readFileSync(pkg, "utf8")).version,
      version,
      `${pkg} is not Paseo ${version}`,
    );
  return server;
}

const digest = (text) => createHash("sha256").update(text).digest("hex");
const failures = [];
const built = {};
for (const [version, alias] of paseoPackages) {
  try {
    const plugins = pathToFileURL(join(serverOf(alias, version), "dist/server/server/plugins/"));
    const { compileDirectoryPlugin } = await import(new URL("compiler-build.js", plugins).href);
    const { evaluateBundle } = await import(new URL("bundle-evaluator.js", plugins).href);
    const { clientBundle, serverBundle } = await compileDirectoryPlugin(plugin, version);
    evaluateBundle(serverBundle);
    built[version] = { clientSha256: digest(clientBundle), serverSha256: digest(serverBundle) };
    console.log(`PASS Paseo ${version} builds the plugin and loads its server`);
  } catch (error) {
    if (error instanceof SimulationPackagesMissing) throw error;
    failures.push(error);
    console.error(`FAIL Paseo ${version}: ${error?.stack ?? error}`);
  }
}
await writeEvidence({
  lane: `bundle-${process.platform}`,
  paseo: Object.keys(built),
  details: built,
});
if (failures.length)
  throw new AggregateError(
    failures,
    `${failures.length} pinned Paseo version(s) cannot build or load the plugin`,
  );

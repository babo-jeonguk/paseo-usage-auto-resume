import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { simulationInstalls } from "../providers/catalog.mjs";
import { installCli } from "../providers/install.mjs";
import { lanes } from "../simulation/lanes.mjs";

const provider = process.argv[2];
const { PROFILE, PASEO, RUNNER_TEMP } = process.env;
const selected = lanes(PROFILE).filter(
  (lane) =>
    lane.platform === process.platform && lane.paseo === PASEO && lane.provider === provider,
);
if (!selected.length) throw new Error(`No simulation for ${process.platform} ${PASEO} ${provider}`);
const { id } = simulationInstalls().find((install) => install.provider === provider);
const cli = await installCli({ id, root: join(RUNNER_TEMP, id) });
for (const { suite, upgradeFrom } of selected) {
  const args = [
    process.execPath,
    "tests/simulation/run.mjs",
    "--paseo",
    PASEO,
    "--provider",
    provider,
    "--suite",
    suite,
    "--cli-path",
    cli.cliPath,
    "--expect-cli",
    cli.version,
  ];
  if (upgradeFrom) args.push("--upgrade-from", upgradeFrom);
  if (process.platform === "linux") {
    // Only the namespace setup needs root. The CLI must not be able to leave loopback.
    args.push("--require-isolated-network");
    args.unshift(
      "sudo",
      "-E",
      "env",
      `PATH=${process.env.PATH}`,
      `HOME=${process.env.HOME}`,
      "unshare",
      "--net",
      "bash",
      "-c",
      'ip link set lo up && exec setpriv --reuid="$1" --regid="$2" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs "${@:3}"',
      "bash",
      String(process.getuid()),
      String(process.getgid()),
    );
  }
  const result = spawnSync(args.shift(), args, {
    stdio: "inherit",
    env: { ...process.env, ...cli.selfUpdate },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = 1;
}

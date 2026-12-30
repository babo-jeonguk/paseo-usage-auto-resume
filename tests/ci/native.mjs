import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import { nativeLanes } from "../providers/catalog.mjs";
import { installCli } from "../providers/install.mjs";

const id = process.argv[2];
const { native, handshakeOnly } = nativeLanes().find((lane) => lane.id === id);
const cli = await installCli({ id, root: join(process.env.RUNNER_TEMP, id) });
const env = {
  ...process.env,
  ...cli.selfUpdate,
  NATIVE_CLI: native,
  NATIVE_CLI_HANDSHAKE_ONLY: handshakeOnly,
  PATH: dirname(cli.launcher) + delimiter + process.env.PATH,
};
const result = spawnSync("npm run test:native", { shell: true, stdio: "inherit", env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

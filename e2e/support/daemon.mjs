import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { daemonSession } from "./listener.mjs";
import { endOwnedProcesses } from "./processes.mjs";
import { RUN_ID } from "./sandbox.mjs";
import { refuseShallowSource } from "./source.mjs";

export { listeningPorts } from "./listener.mjs";

const e2eDir = dirname(dirname(fileURLToPath(import.meta.url)));
const isWin = process.platform === "win32";

export async function startLocalServices(resources, files) {
  const listening = async (child, name) => {
    const [message] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => {
        throw new Error(`${name} did not start`);
      }),
    ]);
    return `http://127.0.0.1:${message.port}`;
  };
  const modelUrl = await listening(
    resources.helper("fake-models.mjs", ["0", files.modelControl, files.modelLog, files.sending]),
    "fake model server",
  );
  const proxyUrl = await listening(
    resources.helper("blackhole-proxy.mjs", ["0", files.proxyLog]),
    "refusing proxy",
  );
  return { modelUrl, proxyUrl };
}

export async function writeDaemonHome(home, { providers, webUi = false, recoveryMark }) {
  await writeFile(
    join(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        daemon: { listen: "127.0.0.1:0", relay: { enabled: false }, mcp: { enabled: false } },
        pluginsEnabled: true,
        features: {
          webUi: { enabled: webUi },
          dictation: { enabled: false },
          voiceMode: { enabled: false },
        },
        agents: { providers, resumeOnStartup: false, resumePrompt: recoveryMark },
      },
      null,
      2,
    ),
  );
}

// The host `runResources` drives. `launch` replaces the CLI as what starts the daemon on the address it is given, and
// `ready` waits for what else the run needs.
export async function paseoHost({
  cliDir,
  sandbox: { home, env, files },
  webUi = false,
  clientId,
  launch,
  ready,
  reuseListen,
}) {
  const versionOf = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  const tools = createRequire(join(cliDir, "package.json"));
  const { DaemonClient, createMemoryDeviceKeyStore } = await import(
    pathToFileURL(tools.resolve("@getpaseo/client/internal/daemon-client"))
  );
  const { readLocalCredentialForTarget } = await import(
    pathToFileURL(tools.resolve("@getpaseo/server/daemon-control"))
  );
  const { WebSocket } = tools("ws");
  let current = cliDir,
    version = versionOf(cliDir);
  const bin = () => join(current, "bin", "paseo");
  // `execFile` must not be replaced by its synchronous form: the Paseo client keeps its session by sending a heartbeat
  // from this event loop, and the daemon closes a socket that sends nothing for 45 s. A CLI call under load can take
  // longer than that.
  const run = promisify(execFile);
  const paseo = async (...a) => {
    if (a[0] === "plugin" && a[1] === "install") refuseShallowSource(a[2]);
    return (
      await run(process.execPath, [bin(), ...a, "--home", home], {
        encoding: "utf8",
        timeout: 240000,
        windowsHide: true,
        env: {
          ...env,
          PASEO_HOME: home,
          ...(session.target ? { PASEO_LISTEN: session.target } : {}),
        },
      })
    ).stdout;
  };
  const launchCli = (listen) => {
    const fd = openSync(files.daemonLog, "a");
    try {
      return spawn(process.execPath, ["--no-maglev", bin(), "daemon", "run", "--home", home], {
        env: {
          ...env,
          PASEO_HOME: home,
          PASEO_LISTEN: listen,
          PASEO_RELAY_ENABLED: "false",
          PASEO_WEB_UI_ENABLED: webUi ? "true" : "false",
        },
        stdio: ["ignore", fd, fd],
        detached: !isWin,
        windowsHide: true,
      });
    } finally {
      closeSync(fd);
    }
  };
  const connectClient = async (target, identity) => {
    // Until Paseo is ready it answers at once with 503. A shorter limit drops good connections on a busy host.
    const c = new DaemonClient({
      url: `ws://${target}/ws`,
      clientType: "cli",
      appVersion: version,
      ...identity,
      webSocketFactory: (url, options) =>
        new WebSocket(url, options?.protocols, { headers: options?.headers }),
      reconnect: { enabled: false },
      connectTimeoutMs: 30000,
    });
    try {
      await c.connect();
      return c;
    } catch (error) {
      await c.close().catch(() => {});
      throw error;
    }
  };
  const openClient = (target) =>
    connectClient(target, {
      clientId,
      localCredential: () => readLocalCredentialForTarget(home, target) ?? undefined,
    }).catch(() => null);
  const session = daemonSession({
    home,
    daemonLog: files.daemonLog,
    reuseListen,
    launch: launch ?? launchCli,
    openClient,
    ready,
  });
  return {
    run,
    paseo,
    get version() {
      return version;
    },
    get target() {
      return session.target;
    },
    switchTo(dir) {
      current = dir;
      version = versionOf(dir);
    },
    launchHelper: (script, a) =>
      spawn(process.execPath, [join(e2eDir, script), ...a], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
        detached: !isWin,
      }),
    launchDaemon: session.launchDaemon,
    connect: session.connect,
    // Another person's device, signed in with an invitation. Needs Paseo 0.23.
    connectGuest: (invite, label) =>
      connectClient(session.target, {
        clientId: `${clientId}-${label}`,
        deviceKeyStore: createMemoryDeviceKeyStore(),
        deviceLabel: label,
        invite,
      }),
    endOwnedProcesses: () => endOwnedProcesses({ [RUN_ID]: env[RUN_ID] }),
    requestStop: () => paseo("daemon", "stop"),
    workerPid: async () => JSON.parse(await paseo("status", "--json")).workerPid ?? null,
  };
}

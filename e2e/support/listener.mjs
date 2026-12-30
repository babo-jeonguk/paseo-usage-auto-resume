import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "./waits.mjs";

const ANY_PORT = "127.0.0.1:0";

const NEWLINE = 10;
// A first launch can be asked before the daemon has made its log.
const readLog = (path) => {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return Buffer.alloc(0);
    throw error;
  }
};
const discard = (client) => {
  client?.close().catch(() => {});
};
const logRecords = (text) =>
  text
    .split("\n")
    .slice(0, -1)
    .flatMap((line) => {
      if (!line.startsWith("{")) return [];
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
export const listeningPorts = (text) =>
  logRecords(text)
    .filter(
      ({ msg, port }) =>
        typeof msg === "string" &&
        msg.startsWith("Server listening on http") &&
        Number.isInteger(port),
    )
    .map(({ port }) => port);

// The daemon binds port 0 and its log says which port that was, so runs at the same time can neither take nor reach each
// other's. With `reuseListen` a restart asks for the address of the launch before it.
export function daemonSession({
  home,
  daemonLog,
  reuseListen = false,
  launch,
  openClient,
  ready = async () => {},
}) {
  let current = null,
    target = null,
    listen = ANY_PORT,
    logFrom = 0,
    midLine = false;
  const freshAddress = () => {
    const log = readLog(daemonLog);
    if (log.length < logFrom) throw new Error(`${daemonLog} was replaced while the daemon started`);
    const lineEnd = midLine ? log.indexOf(NEWLINE, logFrom) : logFrom - 1;
    if (midLine && lineEnd < 0) return null;
    const port = listeningPorts(log.subarray(lineEnd + 1).toString("utf8")).at(-1);
    if (port === undefined) return null;
    if (port < 1 || port > 65535) throw new Error(`the daemon reported port ${port}`);
    const address = `127.0.0.1:${port}`;
    if (listen !== ANY_PORT && address !== listen)
      throw new Error(`the daemon was asked to listen on ${listen} but took ${address}`);
    return address;
  };
  return {
    get target() {
      return target;
    },
    launchDaemon() {
      if (reuseListen) {
        listen = target ?? listen;
        const path = join(home, "config.json"),
          config = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(
          path,
          JSON.stringify({ ...config, daemon: { ...config.daemon, listen } }, null, 2),
        );
      }
      target = null;
      const log = readLog(daemonLog);
      logFrom = log.length;
      midLine = logFrom > 0 && log.at(-1) !== NEWLINE;
      return (current = launch(listen));
    },
    async connect(child) {
      let client = null,
        abandoned = false;
      const assertWanted = () => {
        if (abandoned) throw new Error("the connection was given up");
        if (child !== current) throw new Error("a later launch replaced this daemon");
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error("daemon exited; see " + daemonLog);
      };
      const connected = waitFor(
        async () => {
          assertWanted();
          const address = freshAddress(),
            opened = address && (await openClient(address));
          if (!opened) return null;
          try {
            assertWanted();
          } catch (error) {
            discard(opened);
            throw error;
          }
          client = opened;
          return address;
        },
        "daemon connection",
        240000,
      );
      try {
        const [address] = await Promise.all([connected, ready()]);
        assertWanted();
        target = address;
        return client;
      } catch (error) {
        abandoned = true;
        discard(client);
        throw error;
      }
    },
  };
}

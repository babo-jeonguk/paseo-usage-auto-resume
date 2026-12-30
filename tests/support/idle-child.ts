import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODE = "--idle-case",
  COMPLETED = "idle-child: scenario completed";
const LIMIT_MS = 30_000;

export type Cleanup = (run: () => unknown) => void;
export type Scenario = (cleanup: Cleanup) => Promise<void>;

const inChild = () => process.argv[2] === MODE;

/** Resolves once this process has nothing left to run, so only a scenario in a process of its own can wait for it. */
export function idle(): Promise<void> {
  if (!inChild()) throw new Error("idle() works only in a scenario that runCase started");
  return new Promise((resolve) => {
    process.once("beforeExit", () => resolve());
    // Keeps the event loop alive for one turn, so that two waits in a row get two separate ends of work.
    setImmediate(() => {});
  });
}

async function runScenario(
  cases: Record<string, Scenario>,
  name: string | undefined,
): Promise<void> {
  if (name === undefined || !Object.hasOwn(cases, name))
    throw new Error(`no scenario is named ${name}`);
  const cleanups: Array<() => unknown> = [],
    failures: unknown[] = [];
  try {
    await cases[name]!((run) => {
      cleanups.push(run);
    });
  } catch (error) {
    failures.push(error);
  }
  for (const run of cleanups.reverse()) {
    try {
      await run();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${name} failed`);
  console.log(COMPLETED);
}

/** Starts the scenario this process was asked for. False in the test runner, where the suite registers its tests instead. */
export function runChild(cases: Record<string, Scenario>): boolean {
  if (!inChild()) return false;
  runScenario(cases, process.argv[3]).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
  return true;
}

/** Runs one scenario of the suite in a process of its own, where work that is left keeps `idle` from resolving. */
export async function runCase(suite: string, name: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      new URL("../../server/accounts/test-home.ts", import.meta.url).href,
      fileURLToPath(suite),
      MODE,
      name,
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], timeout: LIMIT_MS, killSignal: "SIGKILL" },
  );
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  process.once("exit", kill);
  try {
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (...end) => resolve(end));
      },
    );
    if (code !== 0 || signal !== null || !stdout.split("\n").includes(COMPLETED)) {
      throw new Error(
        `${name} did not complete (exit code ${code}, signal ${signal})\n${stderr}${stdout}`,
      );
    }
  } finally {
    process.off("exit", kill);
    kill();
  }
}

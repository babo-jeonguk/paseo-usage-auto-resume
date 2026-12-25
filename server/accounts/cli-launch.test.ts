import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { cliHome, cliLaunch, runCli, talkToCli, UnsafeShimError } from "./cli-launch";

const files = (...paths: string[]) => (path: string) => paths.map((entry) => entry.toLowerCase()).includes(path.toLowerCase());
const windowsEnv = { Path: "C:\\Windows\\system32;C:\\npm\\prefix;C:\\Users\\me\\.local\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
const onWindows = (exists: (path: string) => boolean, env: NodeJS.ProcessEnv = windowsEnv, cwd = "C:\\work") =>
  ({ env, cwd, platform: "win32" as const, exists });
const npmShim = files("C:\\npm\\prefix\\claude", "C:\\npm\\prefix\\claude.cmd");
const cmdLine = (launch: { args: string[] }) => launch.args.at(-1);

test("other platforms start the command as given", () => {
  assert.deepEqual(cliLaunch("claude", ["auth", "status", "--json"], { env: { PATH: "/usr/bin" }, cwd: "/work", platform: "linux", exists: () => assert.fail("no lookup") }),
    { file: "claude", args: ["auth", "status", "--json"] });
  assert.deepEqual(cliLaunch("/opt/codex", ["app-server", "--stdio"], { env: {}, cwd: "/work", platform: "darwin" }), { file: "/opt/codex", args: ["app-server", "--stdio"] });
});

test("a Windows npm shim runs through cmd.exe with its path quoted and expansion of ! turned off", () => {
  assert.deepEqual(cliLaunch("claude", ["auth", "status", "--json"], onWindows(npmShim)), {
    file: "C:\\Windows\\system32\\cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", '""C:\\npm\\prefix\\claude.cmd" auth status --json"'],
    windowsVerbatimArguments: true,
  });
});

test("the extensionless POSIX script beside an npm shim is never chosen", () => {
  assert.equal(cmdLine(cliLaunch("C:\\npm\\prefix\\claude", ["--version"], onWindows(npmShim))), '""C:\\npm\\prefix\\claude.cmd" --version"');
});

test("a native executable starts directly, in PATH and then PATHEXT order", () => {
  const both = files("C:\\npm\\prefix\\claude.cmd", "C:\\Users\\me\\.local\\bin\\claude.exe", "C:\\npm\\prefix\\claude.exe");
  assert.deepEqual(cliLaunch("claude", ["--version"], onWindows(both)), { file: "C:\\npm\\prefix\\claude.exe", args: ["--version"] });
  const native = files("C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.deepEqual(cliLaunch("claude", ["--version"], onWindows(native)), { file: "C:\\Users\\me\\.local\\bin\\claude.exe", args: ["--version"] });
  assert.deepEqual(cliLaunch("C:\\tools\\codex.exe", ["--version"], onWindows(files("C:\\tools\\codex.exe"))),
    { file: "C:\\tools\\codex.exe", args: ["--version"] });
});

test("a relative command path is found from the directory the CLI runs in", () => {
  const launch = cliLaunch(".\\bin\\claude", ["--version"], onWindows(files("D:\\project\\bin\\claude.cmd"), windowsEnv, "D:\\project"));
  assert.equal(cmdLine(launch), '""D:\\project\\bin\\claude.cmd" --version"');
});

test("environment names are matched without regard to case, with defaults when missing", () => {
  const launch = cliLaunch("codex", ["app-server", "--stdio"], onWindows(files("C:\\npm\\prefix\\codex.cmd"), { PATH: "C:\\npm\\prefix" }));
  assert.deepEqual(launch, { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", '""C:\\npm\\prefix\\codex.cmd" app-server --stdio"'], windowsVerbatimArguments: true });
});

test("spaces, parentheses, ampersands and ! stay inside the quoted path", () => {
  const path = "C:\\Program Files (x86)\\R&D tools!\\claude.cmd";
  assert.equal(cmdLine(cliLaunch(path, ["auth", "status", "--json"], onWindows(files(path)))), `""${path}" auth status --json"`);
});

test("a path cmd.exe would expand or split is refused rather than run", () => {
  for (const path of ["C:\\%TEMP%\\claude.cmd", 'C:\\odd"name\\claude.cmd']) {
    assert.throws(() => cliLaunch(path, ["--version"], onWindows(files(path))), /safely/);
  }
  assert.throws(() => cliLaunch("claude", ["a&b"], onWindows(npmShim)), UnsafeShimError);
});

test("a CLI that cannot be found keeps its name, so starting it fails as before", () => {
  assert.deepEqual(cliLaunch("claude", ["--version"], onWindows(() => false)), { file: "claude", args: ["--version"] });
});

test("the default home is the profile on Windows and HOME elsewhere", () => {
  const env = { HOME: "/c/Users/me", USERPROFILE: "C:\\Users\\me" };
  assert.equal(cliHome(env, "win32"), "C:\\Users\\me");
  assert.equal(cliHome({ HOME: "/c/Users/me", userprofile: "C:\\Users\\me" }, "win32"), "C:\\Users\\me");
  assert.equal(cliHome(env, "linux"), "/c/Users/me");
});

const node = (script: string) => ({ command: process.execPath, args: ["-e", script] });
const runOptions = { cwd: tmpdir(), env: process.env, timeoutMs: 5_000, maxBytes: 1_000 };

test("a CLI run returns its output, and fails on a non-zero exit", async () => {
  const ok = node("process.stdout.write('ready')");
  assert.equal(await runCli(ok.command, ok.args, runOptions), "ready");
  const failing = node("process.exit(3)");
  await assert.rejects(runCli(failing.command, failing.args, runOptions), /exited with 3/);
});

test("a CLI that hangs or floods its output is stopped and reported", async () => {
  const hang = node("setTimeout(() => {}, 60000)");
  const started = Date.now();
  await assert.rejects(runCli(hang.command, hang.args, { ...runOptions, timeoutMs: 300 }), /timed out/);
  assert.ok(Date.now() - started < 5_000);
  const flood = node("process.stdout.write('x'.repeat(5000)); setTimeout(() => {}, 60000)");
  await assert.rejects(runCli(flood.command, flood.args, runOptions), /too large/);
});

/** A CLI that answers one JSON line at a time; `body` sees each parsed line as `frame`, and it exits with its input. */
const server = (body: string, start = "") => node(`
  const write = (text) => process.stdout.write(text);
  ${start}
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const frame = JSON.parse(line); ${body} });
`);
const talk = <T extends object>(cli: { command: string; args: string[] }, onFrame: (frame: Record<string, unknown>, send: (frame: unknown) => void) => T | undefined, options = {}) =>
  talkToCli(cli.command, cli.args, { ...runOptions, ...options }, { step: 1 }, onFrame);

test("a CLI dialogue answers frame by frame and ends with the first result, whatever still comes", async () => {
  // Lines arrive split and joined, among ones that are no JSON object; the CLI never exits on its own before its input closes.
  const cli = server(`
    if (frame.step === 1) { write('warming up\\n[1]\\n\\n{"step":'); setTimeout(() => write('2}\\n'), 50); }
    if (frame.step === 3) write('{"step":4}\\n{"step":5}\\n');
  `);
  const seen: unknown[] = [];
  const result = await talk(cli, (frame, send) => {
    seen.push(frame);
    if (frame.step === 2) send({ step: 3 });
    return frame.step === 4 ? { done: true } : undefined;
  });
  assert.deepEqual(result, { done: true });
  assert.deepEqual(seen, [{ step: 2 }, { step: 4 }]);
});

test("a CLI dialogue that cannot finish says why", async () => {
  const never = () => undefined;
  // What it wrote without ending the line is not an answer.
  await assert.rejects(talk(server("write('{\"step\":2}'); process.exit(0);"), () => ({})), { message: "Status closed" });
  await assert.rejects(talk({ command: "usage-auto-resume-no-such-cli", args: [] }, never), { message: /^Status (unavailable|input closed)$/ });
  await assert.rejects(talk(server(""), never, { timeoutMs: 300 }), { message: "Status timeout" });
  await assert.rejects(talk(server("write('{\"step\":2}\\n');"), () => { throw new Error("Unsupported status"); }), { message: "Unsupported status" });
});

test("a CLI dialogue's output limit counts bytes, and output past it is not read", async () => {
  // Two writes split one character; the limit counts its bytes, not its length.
  const line = `{"text":"é"}\n`, size = Buffer.byteLength(line);
  const cli = server(`const bytes = Buffer.from(${JSON.stringify(line)}); process.stdout.write(bytes.subarray(0, 10)); setTimeout(() => process.stdout.write(bytes.subarray(10)), 50);`);
  assert.deepEqual(await talk(cli, (frame) => frame, { maxBytes: size }), { text: "é" });
  await assert.rejects(talk(cli, (frame) => frame, { maxBytes: size - 1 }), { message: "Status too large" });
  // A whole line that fits is not taken from a write that goes past the limit.
  let seen = 0;
  const excess = server(`write('{"step":2}\\n' + "x".repeat(100));`);
  await assert.rejects(talk(excess, (frame) => { seen += 1; return frame; }, { maxBytes: 50 }), { message: "Status too large" });
  assert.equal(seen, 0);
});

test("a CLI dialogue stops its CLI, at once outside Windows, before it answers", async () => {
  // Kept alive past its input closing, as a server that is still working would be, but not for good if nothing stops it.
  const cli = server(`write(JSON.stringify({ pid: process.pid }) + "\\n");`, "setTimeout(() => process.exit(), 20_000);");
  let started = 0;
  const { pid } = await talk(cli, (frame) => { started = Date.now(); return frame; }) as { pid: number };
  if (process.platform !== "win32") assert.ok(Date.now() - started < 1_900, "no grace period where a shim cannot leave a tree behind");
  const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const until = Date.now() + 5_000; running() && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(running(), false);
});

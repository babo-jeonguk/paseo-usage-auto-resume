// The weekly provider update. `select` writes the pins to try, `apply` puts them into a checkout, `report` opens a pull
// request or an issue from the finished jobs, and `pin` pins one install by hand. See docs/provider-testing.md.
import { exec, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import {
  compareStableVersions,
  isExactStableVersion,
  paseoPackages,
} from "../simulation/paseo-versions.mjs";
import {
  installOf,
  movingInstalls,
  pinFiles,
  PINS,
  PROVIDERS,
  readPin,
  updateLanes,
} from "./catalog.mjs";
import {
  branchOf,
  branchVersion,
  failedVersions,
  failureText,
  failureTitle,
  githubReleases,
  heldBackText,
  isCreationDisabled,
  judgeLanes,
  npmReleases,
  prBody,
  proposedVersions,
  prTitle,
  selectCandidate,
  unopenedText,
} from "./update.mjs";

const BASE = "main";
const LABEL = "provider-update";
const DAY_MS = 86_400_000;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const pages = async (io, endpoint) =>
  JSON.parse(await io.gh(["api", "--paginate", "--slurp", endpoint])).flat();
const isBot = ({ user }) => user?.login === "github-actions[bot]" && user.type === "Bot";

// The pull requests this update opened itself. One a person opened, or a branch alone, does not show that a release was checked.
async function ownPrs(io, provider) {
  const pulls = await pages(io, `repos/{owner}/{repo}/pulls?state=all&base=${BASE}&per_page=100`);
  return pulls
    .filter(isBot)
    .map(({ number, state, head, body }) => ({
      number,
      state,
      branch: head.ref,
      versions: proposedVersions(body ?? "", provider),
    }))
    .filter(({ versions }) => versions.length);
}

async function unverifiedBranch(io, provider, pinned, prs) {
  const refs = await pages(
    io,
    `repos/{owner}/{repo}/git/matching-refs/heads/chore/provider-update-${provider}-`,
  );
  return refs
    .map(({ ref }) => ref.replace("refs/heads/", ""))
    .find((branch) => {
      const version = branchVersion(branch, provider);
      return (
        version &&
        compareStableVersions(version, pinned) > 0 &&
        !prs.some((pr) => pr.branch === branch)
      );
    });
}

async function failureIssue(io, provider) {
  const issues = await pages(
    io,
    `repos/{owner}/{repo}/issues?labels=${LABEL}&state=open&per_page=100`,
  );
  for (const issue of issues.filter((each) => isBot(each) && !each.pull_request)) {
    const comments = await pages(
      io,
      `repos/{owner}/{repo}/issues/${issue.number}/comments?per_page=100`,
    );
    const versions = failedVersions(
      [issue, ...comments.filter(isBot)].map(({ body }) => body ?? ""),
      provider,
    );
    if (versions.length) return { number: issue.number, versions };
  }
}

async function releasesOf(io, provider) {
  const { package: name, repository } = PROVIDERS[provider];
  if (name)
    return npmReleases(await io.json(`https://registry.npmjs.org/${name.replace("/", "%2f")}`));
  return githubReleases(
    JSON.parse(await io.gh(["api", `repos/${repository}/releases?per_page=100`])),
  );
}

const PIN_FILES = {
  async npm(io, { id, provider }, version) {
    const name = PROVIDERS[provider].package;
    const manifest = json({
      name: `usage-auto-resume-${id}`,
      private: true,
      dependencies: { [name]: version },
      allowScripts: { [`${name}@${version}`]: true },
    });
    return [manifest, await io.npmLock(manifest)];
  },
  async "claude-native"(io, _, version) {
    const base = `https://downloads.claude.ai/claude-code-releases/${version}`;
    const { platforms } = await io.json(`${base}/manifest.json`);
    const artifact = (platform) => ({
      url: `${base}/${platform}/${platforms[platform].binary}`,
      sha256: platforms[platform].checksum,
    });
    return [
      json({
        version,
        artifacts: { "linux-x64": artifact("linux-x64"), "win32-x64": artifact("win32-x64") },
      }),
    ];
  },
  async "github-archive"(io, { provider }, version) {
    const { assets } = JSON.parse(
      await io.gh(["api", `repos/${PROVIDERS[provider].repository}/releases/tags/${version}`]),
    );
    const artifact = (file) => {
      const { browser_download_url: url, digest } = assets.find(({ name }) => name === file);
      return { url, sha256: digest?.replace(/^sha256:/, "") };
    };
    return [
      json({
        version,
        artifacts: {
          "linux-x64": artifact("agy_cli_linux_x64.tar.gz"),
          "win32-x64": artifact("agy_cli_windows_x64.zip"),
          "darwin-arm64": artifact("agy_cli_mac_arm64.tar.gz"),
          "darwin-x64": artifact("agy_cli_mac_x64.tar.gz"),
        },
      }),
    ];
  },
};

async function newPin(io, id, version) {
  const install = installOf(id);
  const texts = await PIN_FILES[install.kind](io, install, version);
  return Object.fromEntries(
    pinFiles(install).map((file, index) => [`${id}/${file}`, texts[index]]),
  );
}

async function writePins(io, files) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(io.pins, file, ".."), { recursive: true });
    await writeFile(join(io.pins, file), text);
  }
}

async function pin(io, { id, version }) {
  if (!isExactStableVersion(version))
    throw new Error("--version must be an exact release such as 1.2.3");
  await writePins(io, await newPin(io, id, version));
  await readPin(id, io.pins);
}

async function pinnedVersion(io, provider) {
  const [install] = movingInstalls(provider);
  return (await readPin(install.id, io.pins)).version;
}

async function alreadyHandled(io, provider, candidate) {
  const pr = (await ownPrs(io, provider)).find(({ versions }) => versions.includes(candidate));
  if (pr) return `pull request ${pr.number} (${pr.state}) proposes it`;
  const issue = await failureIssue(io, provider);
  if (issue?.versions.includes(candidate)) return `issue ${issue.number} reports it`;
}

async function select(io, { provider: only, force, out, "min-age-days": days = "3" }) {
  if (!/^\d+(\.\d+)?$/.test(days)) throw new Error("--min-age-days must be a number of days");
  await mkdir(out, { recursive: true });
  const paseoVersions = [...paseoPackages.keys()].sort(compareStableVersions);
  const proposals = [],
    lanes = [];
  for (const provider of only ? [only] : Object.keys(PROVIDERS)) {
    const pinned = await pinnedVersion(io, provider);
    const candidate = selectCandidate(
      await releasesOf(io, provider),
      pinned,
      io.now(),
      Number(days) * DAY_MS,
    );
    const handled = candidate && !force && (await alreadyHandled(io, provider, candidate));
    io.log(
      `${provider}: pinned ${pinned}, ${candidate ? `candidate ${candidate}` : "up to date"}${handled ? `; ${handled}` : ""}`,
    );
    if (!candidate || handled) continue;
    const files = {};
    for (const { id } of movingInstalls(provider))
      Object.assign(files, await newPin(io, id, candidate));
    const text = json({ provider, candidate, files });
    await writeFile(join(out, `${provider}.json`), text);
    proposals.push({ provider, candidate, pinned, sha256: sha256(text) });
    lanes.push(...updateLanes(provider, paseoVersions));
  }
  await io.output({ proposals: JSON.stringify(proposals), lanes: JSON.stringify(lanes) });
}

// The digest comes from the `select` job's output, so a proposal changed after it was selected is refused.
async function apply(io, { dir, provider, sha256: expected }) {
  const text = await readFile(join(dir, `${provider}.json`), "utf8");
  if (sha256(text) !== expected)
    throw new Error(`the ${provider} proposal does not have the selected sha256`);
  const { candidate, files } = JSON.parse(text);
  await writePins(io, files);
  for (const { id } of movingInstalls(provider)) {
    const { version } = await readPin(id, io.pins);
    if (version !== candidate)
      throw new Error(`the ${provider} proposal pins ${id} to ${version}, not ${candidate}`);
  }
}

const ensureLabel = (io) =>
  io.gh([
    "label",
    "create",
    LABEL,
    "--color",
    "1d76db",
    "--description",
    "Provider CLI updates",
    "--force",
  ]);

// The lanes vouch for the commit they ran on, so nothing is published about another one.
async function remoteHeads(io, branch, tested) {
  const lines = await io.git(["ls-remote", "origin", `refs/heads/${BASE}`, `refs/heads/${branch}`]);
  const heads = new Map(
    lines
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t").reverse()),
  );
  const main = heads.get(`refs/heads/${BASE}`);
  if (main !== tested)
    throw new Error(
      `${BASE} moved from ${tested} to ${main} during the checks; run the update again`,
    );
  return heads;
}

async function propose(io, update, { dir, tested }) {
  const { provider, candidate } = update;
  const prs = await ownPrs(io, provider),
    open = prs.filter(({ state }) => state === "open");
  const same = open.find(({ versions }) => versions.includes(candidate));
  if (same) {
    io.log(`${provider}: pull request ${same.number} already proposes ${candidate}`);
    return;
  }
  const existing = await unverifiedBranch(io, provider, update.pinned, prs);
  if (existing) {
    await io.summary(heldBackText(update, existing, io.env));
    throw new Error(
      `${provider} ${candidate} passed, but the branch ${existing} is still there; nothing was pushed`,
    );
  }
  const branch = branchOf(update, io.env),
    title = prTitle(update);
  if ((await remoteHeads(io, branch, tested)).has(`refs/heads/${branch}`))
    throw new Error(`the branch ${branch} already exists`);
  const folders = movingInstalls(provider).map(({ id }) => `tests/providers/pins/${id}`);
  await io.git(["checkout", "-b", branch, tested]);
  await apply(io, { dir, provider, sha256: update.sha256 });
  await io.git(["add", "--", ...folders]);
  await io.git([
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    title,
  ]);
  const commit = (await io.git(["rev-parse", "HEAD"])).trim();
  await io.git(["push", "origin", `HEAD:refs/heads/${branch}`]);
  await ensureLabel(io);
  const body = prBody({ ...update, tested, commit, older: open.map(({ number }) => number) });
  try {
    await io.gh(
      [
        "pr",
        "create",
        "--base",
        BASE,
        "--head",
        branch,
        "--title",
        title,
        "--label",
        LABEL,
        "--body-file",
        "-",
      ],
      body,
    );
  } catch (error) {
    if (!isCreationDisabled(error.message)) throw error;
    await io.summary(unopenedText({ provider, branch, commit, title, body }, io.env));
    throw new Error(
      `${provider} ${candidate} passed and ${branch} is pushed, but no pull request was opened: this repository does not let GitHub Actions create one`,
      { cause: error },
    );
  }
}

async function reportFailure(io, update, { tested }) {
  await remoteHeads(io, BASE, tested);
  const issue = await failureIssue(io, update.provider);
  if (issue?.versions.includes(update.candidate)) return;
  const text = failureText({ ...update, owner: io.env.GITHUB_REPOSITORY_OWNER });
  if (issue) {
    await io.gh(["issue", "comment", String(issue.number), "--body-file", "-"], text);
    return;
  }
  await ensureLabel(io);
  await io.gh(
    [
      "issue",
      "create",
      "--title",
      failureTitle(update.provider),
      "--label",
      LABEL,
      "--body-file",
      "-",
    ],
    text,
  );
}

async function report(io, { proposals, dir, "run-url": runUrl, "dry-run": dryRun }) {
  const jobs = (
    await pages(
      io,
      `repos/{owner}/{repo}/actions/runs/${io.env.GITHUB_RUN_ID}/jobs?filter=latest&per_page=100`,
    )
  ).flatMap((page) => page.jobs);
  const paseoVersions = [...paseoPackages.keys()].sort(compareStableVersions);
  const tested = io.env.GITHUB_SHA;
  if ((await io.git(["rev-parse", "HEAD"])).trim() !== tested)
    throw new Error(`the checkout is not ${tested}, the commit the releases were checked on`);
  const problems = [];
  for (const proposal of JSON.parse(proposals)) {
    const { provider, candidate } = proposal;
    const lanes = updateLanes(provider, paseoVersions);
    const { result, failures, incomplete } = judgeLanes(lanes, jobs);
    io.log(`${provider} ${candidate}: ${result}`);
    try {
      if (result === "incomplete")
        throw new Error(
          [
            `${provider} ${candidate} was not fully checked: ${incomplete.join(", ")}`,
            ...failures.map(
              ({ lane, stage }) => `  also failed, but not reported: ${lane}: ${stage}`,
            ),
          ].join("\n"),
        );
      if (dryRun) continue;
      const update = { ...proposal, runUrl, lanes, failures };
      await (result === "passed" ? propose : reportFailure)(io, update, { dir, tested });
    } catch (error) {
      problems.push(error);
    }
  }
  if (problems.length)
    throw new AggregateError(problems, problems.map(({ message }) => message).join("\n"));
}

const string = { type: "string" },
  boolean = { type: "boolean" };
const COMMANDS = {
  select: {
    run: select,
    needs: ["out"],
    options: { out: string, provider: string, "min-age-days": string, force: boolean },
    onBase: true,
  },
  apply: {
    run: apply,
    needs: ["dir", "provider", "sha256"],
    options: { dir: string, provider: string, sha256: string },
  },
  report: {
    run: report,
    needs: ["dir", "proposals", "run-url"],
    options: { dir: string, proposals: string, "run-url": string, "dry-run": boolean },
    onBase: true,
  },
  pin: { run: pin, needs: ["id", "version"], options: { id: string, version: string } },
};

export async function main([name, ...args], io) {
  const command = COMMANDS[name];
  if (!command) throw new Error(`choose one of ${Object.keys(COMMANDS).join(", ")}`);
  const { values } = parseArgs({ args, options: command.options });
  for (const option of command.needs)
    if (values[option] === undefined) throw new Error(`--${option} is required`);
  if (values.provider !== undefined && !Object.hasOwn(PROVIDERS, values.provider))
    throw new Error(`unknown provider ${values.provider}`);
  if (command.onBase && io.env.GITHUB_REF !== `refs/heads/${BASE}`)
    throw new Error(`${name} runs on ${BASE} only (GITHUB_REF=refs/heads/${BASE})`);
  await command.run(io, values);
}

function text(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              `${command} ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || error.message}`,
            ),
          );
        else resolve(stdout);
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

const realIo = {
  env: process.env,
  pins: PINS,
  now: Date.now,
  log: console.log,
  gh: (args, input) => text("gh", args, input),
  git: (args) => text("git", args),
  async output(values) {
    for (const [name, value] of Object.entries(values)) {
      if (process.env.GITHUB_OUTPUT)
        await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
      else console.log(`${name}=${value}`);
    }
  },
  async summary(text) {
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    else console.log(text);
  },
  async json(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.json();
  },
  async npmLock(manifest) {
    const cwd = await mkdtemp(join(tmpdir(), "uar-lock-"));
    try {
      await writeFile(join(cwd, "package.json"), manifest);
      await promisify(exec)(
        "npm install --package-lock-only --ignore-scripts --no-audit --no-fund",
        { cwd, timeout: 120_000 },
      );
      return await readFile(join(cwd, "package-lock.json"), "utf8");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
};

if (import.meta.main) await main(process.argv.slice(2), realIo);

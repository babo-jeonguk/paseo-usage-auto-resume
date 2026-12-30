// An isolated daemon for signing off by hand: a tester connects the app under test and causes each state from here.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { runResources } from "../../e2e/run-resources.mjs";
import { paseoHost } from "../../e2e/support/daemon.mjs";
import { makeSandbox, pathEntries } from "../../e2e/support/sandbox.mjs";
import { PLUGIN } from "../../e2e/support/session.mjs";
import { iso } from "../../e2e/support/waits.mjs";
import { nativeFixture, startFixture } from "./fixture.mjs";
import { releaseArgs } from "./run.mjs";
import { PLATFORMS, manualTemplate } from "./signoff.mjs";

const args = releaseArgs({ platform: Object.keys(PLATFORMS).join("|") }, {});
assert(
  Object.hasOwn(PLATFORMS, args.platform),
  `--platform takes one of ${Object.keys(PLATFORMS).join(", ")}`,
);
const root = await mkdtemp(join(tmpdir(), "Usage Auto Resume manual "));
const sandbox = await makeSandbox(root, pathEntries(args.path));
const host = await paseoHost({ cliDir: resolve(args.cli), sandbox, clientId: "uar-native-manual" });
const resources = runResources(host);
const lines = createInterface({ input: process.stdin, output: process.stdout });

await resources
  .use(async () => {
    await startFixture({ resources, sandbox, args });
    const fixture = nativeFixture({
      resources,
      host,
      sandbox,
      args,
      report: {},
      daemonLog: sandbox.files.daemonLog,
    });
    await fixture.install();
    await fixture.patch(() => resources.client.reloadPlugin(PLUGIN));
    const agent = await fixture.conversation("Manual release sign-off");
    const continues = fixture.newContinues("claude");
    const out = resolve(args.out);
    await mkdir(out, { recursive: true });
    const record = join(out, `manual-${args.platform}-${Date.now()}.json`);
    await writeFile(
      record,
      JSON.stringify(
        manualTemplate({
          platform: args.platform,
          candidate: args.candidate,
          paseo: host.version,
          source: args.source,
        }),
        null,
        2,
      ) + "\n",
    );
    const status = async () => ({
      reservation: (await fixture.jobOf(agent)) ?? null,
      continuesSent: continues.count(),
      history: (await fixture.history(agent)).map(({ outcome, trigger, reason }) => ({
        outcome,
        trigger,
        reason,
      })),
    });
    const commands = {
      limit: () => fixture.limit(agent),
      "used-up": () => fixture.setUsage({ usage: "limited", until: iso(Date.now() + 40 * 60_000) }),
      ready: () => fixture.setUsage({}),
      due: async () => {
        const job = await fixture.jobOf(agent);
        assert(job, "there is no reservation; use limit first");
        await fixture.makeDue(job);
      },
      status: () => {},
      errors: () => fixture.assertClean(),
    };
    console.log(
      `Paseo ${host.version} with ${args.candidate}\nConnect the app by Direct connection to ${host.target} and open "${agent.title}".\nRecord what you see in ${record}\nCommands: ${Object.keys(commands).join(", ")}, quit`,
    );
    lines.setPrompt("> ");
    lines.prompt();
    for await (const line of lines) {
      const name = line.trim();
      if (name === "quit") break;
      if (name) {
        try {
          assert(Object.hasOwn(commands, name), `Unknown command ${name}`);
          await commands[name]();
          console.log(JSON.stringify(await status(), null, 2));
        } catch (error) {
          console.log(error.message);
        }
      }
      lines.prompt();
    }
  })
  .finally(() => lines.close());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
process.exit(0);

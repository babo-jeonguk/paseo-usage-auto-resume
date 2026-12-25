import assert from "node:assert/strict";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: root });

/** What lint says about each line of `code` as the content of `file`. */
async function findings(file: string, code: string[]): Promise<string[]> {
  const [result] = await eslint.lintText(code.join("\n"), { filePath: join(root, file) });
  assert.ok(result, `${file} is not linted`);
  const found = code.map(() => "");
  for (const { line, message } of result.messages) found[line - 1] += message;
  return found;
}

// Written out here, so that a change of the order in the configuration shows.
const open: Record<string, string[]> = {
  "server": ["server/stops", "server/reservations", "server/accounts", "server/session", "server/paseo", "shared"],
  "server/stops": ["server/reservations", "server/accounts", "server/session", "server/paseo", "shared"],
  "server/reservations": ["server/accounts", "server/session", "server/paseo", "shared"],
  "server/accounts": ["server/session", "server/paseo", "shared"],
  "server/session": ["server/paseo", "shared"],
  "server/paseo": ["shared"],
  "client/reservations": ["client/common", "shared"],
  "client/settings": ["client/common", "shared"],
  "client/common": ["shared"],
  "shared": [],
};

test("a folder imports only from itself and the folders below it, its tests too", async () => {
  const targets = [...Object.keys(open), ".", "client", "scripts", "server/unlisted"];
  for (const [folder, below] of Object.entries(open)) for (const file of ["a.ts", "a.test.ts"]) {
    const found = await findings(`${folder}/${file}`, targets.map((to) => {
      const path = posix.relative(folder, `${to}/b`);
      return `import "${path.startsWith(".") ? path : `./${path}`}";`;
    }));
    assert.deepEqual(targets.filter((_, i) => !found[i]), targets.filter(to => to === folder || below.includes(to)), `${folder}/${file}`);
    for (const message of found) assert.match(message, /^$|imports only from/);
  }
});

test("every form that names a module counts", async () => {
  const forms = (path: string) => [
    `import { a } from "${path}";`, `import type { B } from "${path}";`, `export { c } from "${path}";`,
    `export type { D } from "${path}";`, `export * from "${path}";`, `import e = require("${path}");`,
    `require("${path}");`, `void import("${path}");`, `type F = import("${path}").F;`,
  ];
  for (const message of await findings("server/session/a.ts", forms("../accounts/b"))) assert.match(message, /imports only from/);
  assert.deepEqual((await findings("server/session/a.ts", [...forms("../paseo/b"), ...forms("zod")])).filter(Boolean), []);
  for (const message of await findings("server/session/a.ts", ["void import(`../accounts/b`);", "require(`../accounts/b`);"]))
    assert.match(message, /plain string/);
});

test("a path passes only when it ends in one file name after an open folder", async () => {
  const lines = (paths: string[]) => paths.flatMap(path => [`import ${JSON.stringify(path)};`, `require(${JSON.stringify(path)});`]);
  const refused = lines(["../paseo/b/../../accounts/b", "../paseo/b\\..\\..\\accounts\\b", "./b\\..\\..\\accounts\\b", "../paseo/..", "..", "."]);
  assert.deepEqual((await findings("server/session/a.ts", refused)).map(message => /imports only from/.test(message)), refused.map(() => true));
  assert.deepEqual((await findings("server/session/a.ts", lines(["./.b", "../paseo/.b", "../paseo/b.d.ts"]))).filter(Boolean), []);
});

test("a file in a folder without a place in the order is reported", async () => {
  for (const file of ["server/unlisted/a.ts", "client/unlisted/a.tsx", "client/a.ts", "shared/unlisted/a.ts", "server/accounts/unlisted/a.ts"])
    assert.match((await findings(file, ["export const a = 1;"]))[0]!, /no place in the import order/, file);
});

test("a comment does not turn a rule off", async () => {
  const [message] = await findings("server/session/a.ts", [`import "../accounts/b"; // eslint-disable-line`]);
  assert.match(message!, /imports only from.*has no effect/);
});

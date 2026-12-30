import assert from "node:assert/strict";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: root });

async function findings(file: string, code: string[]): Promise<string[]> {
  const [result] = await eslint.lintText(code.join("\n"), { filePath: join(root, file) });
  assert.ok(result, `${file} is not linted`);
  const found = code.map(() => "");
  for (const { line, message } of result.messages) found[line - 1] += message;
  return found;
}

// The order is repeated here instead of read from the configuration, so that a change of the order there fails this
// test.
const open: Record<string, string[]> = {
  server: [
    "server/stops",
    "server/reservations",
    "server/accounts",
    "server/session",
    "server/paseo",
    "shared",
  ],
  "server/stops": [
    "server/reservations",
    "server/accounts",
    "server/session",
    "server/paseo",
    "shared",
  ],
  "server/reservations": ["server/accounts", "server/session", "server/paseo", "shared"],
  "server/accounts": ["server/session", "server/paseo", "shared"],
  "server/session": ["server/paseo", "shared"],
  "server/paseo": ["shared"],
  "client/reservations": ["client/common", "shared"],
  "client/settings": ["client/common", "shared"],
  "client/common": ["shared"],
  shared: [],
};

test("a folder imports only from itself and the folders below it, its tests too", async () => {
  const targets = [...Object.keys(open), ".", "client", "scripts", "server/unlisted"];
  for (const [folder, below] of Object.entries(open))
    for (const file of ["a.ts", "a.test.ts"]) {
      const found = await findings(
        `${folder}/${file}`,
        targets.map((to) => {
          const path = posix.relative(folder, `${to}/b`);
          return `import "${path.startsWith(".") ? path : `./${path}`}";`;
        }),
      );
      assert.deepEqual(
        targets.filter((_, i) => !found[i]),
        targets.filter((to) => to === folder || below.includes(to)),
        `${folder}/${file}`,
      );
      for (const message of found) assert.match(message, /^$|imports only from/);
    }
});

test("every form that names a module counts", async () => {
  const forms = (path: string) => [
    `import { a } from "${path}";`,
    `import type { B } from "${path}";`,
    `export { c } from "${path}";`,
    `export type { D } from "${path}";`,
    `export * from "${path}";`,
    `import e = require("${path}");`,
    `require("${path}");`,
    `void import("${path}");`,
    `type F = import("${path}").F;`,
  ];
  for (const message of await findings("server/session/a.ts", forms("../accounts/b")))
    assert.match(message, /imports only from/);
  assert.deepEqual(
    (await findings("server/session/a.ts", [...forms("../paseo/b"), ...forms("zod")])).filter(
      Boolean,
    ),
    [],
  );
  for (const message of await findings("server/session/a.ts", [
    "void import(`../accounts/b`);",
    "require(`../accounts/b`);",
  ]))
    assert.match(message, /plain string/);
});

test("a path passes only when it ends in one file name after an open folder", async () => {
  const lines = (paths: string[]) =>
    paths.flatMap((path) => [
      `import ${JSON.stringify(path)};`,
      `require(${JSON.stringify(path)});`,
    ]);
  const refused = lines([
    "../paseo/b/../../accounts/b",
    "../paseo/b\\..\\..\\accounts\\b",
    "./b\\..\\..\\accounts\\b",
    "../paseo/..",
    "..",
    ".",
  ]);
  assert.deepEqual(
    (await findings("server/session/a.ts", refused)).map((message) =>
      /imports only from/.test(message),
    ),
    refused.map(() => true),
  );
  assert.deepEqual(
    (
      await findings("server/session/a.ts", lines(["./.b", "../paseo/.b", "../paseo/b.d.ts"]))
    ).filter(Boolean),
    [],
  );
});

test("a file in a folder without a place in the order is reported", async () => {
  for (const file of [
    "server/unlisted/a.ts",
    "client/unlisted/a.tsx",
    "client/a.ts",
    "shared/unlisted/a.ts",
    "server/accounts/unlisted/a.ts",
  ])
    assert.match(
      (await findings(file, ["export const a = 1;"]))[0]!,
      /no place in the import order/,
      file,
    );
});

test("a comment does not turn a rule off", async () => {
  const [message] = await findings("server/session/a.ts", [
    `import "../accounts/b"; // eslint-disable-line`,
  ]);
  assert.match(message!, /imports only from.*has no effect/);
});

test("client code gives a control's state only in the form the web reads too", async () => {
  const refused = [
    "<Pressable accessibilityState={{ disabled: locked }} disabled={locked} />;",
    "<Pressable accessibilityState={{ expanded: open }} aria-expanded={open} />;",
    "<Native.Pressable accessibilityState={state} />;",
  ];
  const allowed = [
    "<Pressable disabled={locked} aria-expanded={open} />;",
    "<Pressable aria-checked={false} />;",
    "<Pressable aria-busy={saving} disabled={saving || unchanged} />;",
    "<View aria-disabled accessibilityRole='button' accessibilityLabel='Save' accessibilityHint='Saves' />;",
    "void { accessibilityState: 1 };",
  ];
  for (const file of [
    "client/common/a.tsx",
    "client/reservations/a.tsx",
    "client/settings/a.tsx",
    "index.client.tsx",
  ]) {
    const found = await findings(file, [...refused, ...allowed]);
    for (const [index, line] of refused.entries())
      assert.match(found[index]!, /accessibilityState/, `${file}: ${line}`);
    assert.deepEqual(
      found.slice(refused.length),
      allowed.map(() => ""),
      file,
    );
  }
});

test("the control state rule and the import rules hold in the same client file", async () => {
  for (const [folder, beside] of [
    ["client/common", "reservations"],
    ["client/reservations", "settings"],
    ["client/settings", "reservations"],
  ]) {
    const [state, closed, computed, own] = await findings(`${folder}/a.tsx`, [
      "<Pressable accessibilityState={state} />;",
      `void import("../${beside}/b");`,
      "void import(path);",
      'void import("./b");',
    ]);
    assert.match(state!, /accessibilityState/, folder);
    assert.match(closed!, /imports only from/, folder);
    assert.match(computed!, /plain string/, folder);
    assert.equal(own, "", folder);
  }
});

test("the control state rule covers client code only", async () => {
  assert.deepEqual(await findings("scripts/a.tsx", ["<Pressable accessibilityState={state} />;"]), [
    "",
  ]);
});

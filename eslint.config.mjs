import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import { githubRepository } from "./scripts/comment-judgment.mts";
import commentRules from "./scripts/eslint-comment-rules.mjs";

// This repository's own issue in `owner/repo#1` form is work history too.
const ownRepository = githubRepository(JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")).repository);

// Each side from top to bottom: a file imports only from its own folder and from folders on later lines.
const sides = [
  [
    ["server"],
    ["server/stops"],
    ["server/reservations"],
    ["server/accounts"],
    ["server/session"],
    ["server/paseo"],
    ["shared"],
  ],
  [
    ["client/reservations", "client/settings"],
    ["client/common"],
    ["shared"],
  ],
];

const importDirection = sides.flatMap(side => side.flatMap((line, index) => line.map((folder) => {
  const lower = side.slice(index + 1).flat();
  const open = [folder, ...lower].map(to => posix.relative(folder, `${to}/file`).slice(0, -"file".length).replaceAll(".", "\\."));
  // Any relative path but one to a file right in an open folder.
  const closed = new RegExp(`^(?=\\.)(?!(?:\\./)?(?:${open.join("|")})[^/\\\\]*[^./\\\\]$)`).source;
  const message = `${folder}/ imports only from ${["its own folder", ...lower.map(to => `${to}/`)].join(", ")} (sides in eslint.config.mjs).`;
  return {
    files: [`${folder}/*`],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ regex: closed, message }] }],
      // The forms no-restricted-imports does not read.
      "no-restricted-syntax": ["error", {
        selector: `:matches(ImportExpression, TSImportType)[source.value=/${closed}/], CallExpression[callee.name='require'][arguments.0.value=/${closed}/]`,
        message,
      }, {
        selector: "ImportExpression:not([source.type='Literal']), CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
        message: "Write the path as a plain string: lint cannot see where a computed one leads.",
      }],
    },
  };
})));

export default defineConfig([
  globalIgnores([".cache/typescript/", "**/.scratch/", "**/coverage/", "e2e/out-*/"]),
  { files: ["**/*.{ts,tsx,mts,cts,jsx}"], languageOptions: { parser: tseslint.parser } },
  { linterOptions: { noInlineConfig: true } },
  {
    files: ["server/**", "client/**", "shared/**"],
    ignores: importDirection.flatMap(({ files }) => files),
    rules: { "no-restricted-syntax": ["error", { selector: "Program", message: "This folder has no place in the import order: add it to sides in eslint.config.mjs." }] },
  },
  ...importDirection,
  {
    files: [
      "shared/*",
      "server/paseo/*",
      "server/session/*",
      "server/accounts/*",
      "server/reservations/*",
      "server/stops/*",
      "server/*",
      "client/common/*",
      "client/reservations/*",
      "client/settings/*",
      "scripts/*",
      "e2e/*",
    ],
    plugins: { comments: commentRules },
    rules: {
      "comments/no-history-comment": ["error", { repository: ownRepository }],
      "comments/no-separator-comment": "error",
      "comments/max-comment-lines": "error",
      "comments/no-history-title": ["error", { repository: ownRepository }],
    },
  },
]);

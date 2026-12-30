import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import { githubRepository } from "./scripts/comment-judgment.mts";
import commentRules from "./scripts/eslint-comment-rules.mjs";

const ownRepository = githubRepository(
  JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")).repository,
);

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
  [["client/reservations", "client/settings"], ["client/common"], ["shared"]],
];

const clientControlState = {
  selector: "JSXAttribute[name.name='accessibilityState']",
  message:
    "The web does not read accessibilityState. Use the matching aria-* prop, which native reads too, and `disabled` to lock a Pressable.",
};

const importDirection = sides.flatMap((side) =>
  side.flatMap((line, index) =>
    line.map((folder) => {
      const lower = side.slice(index + 1).flat();
      const open = [folder, ...lower].map((to) =>
        posix.relative(folder, `${to}/file`).slice(0, -"file".length).replaceAll(".", "\\."),
      );
      const closed = new RegExp(`^(?=\\.)(?!(?:\\./)?(?:${open.join("|")})[^/\\\\]*[^./\\\\]$)`)
        .source;
      const message = `${folder}/ imports only from ${["its own folder", ...lower.map((to) => `${to}/`)].join(", ")} (sides in eslint.config.mjs).`;
      return {
        files: [`${folder}/*`],
        rules: {
          "no-restricted-imports": ["error", { patterns: [{ regex: closed, message }] }],
          // `no-restricted-imports` does not read these forms of import.
          "no-restricted-syntax": [
            "error",
            {
              selector: `:matches(ImportExpression, TSImportType)[source.value=/${closed}/], CallExpression[callee.name='require'][arguments.0.value=/${closed}/]`,
              message,
            },
            {
              selector:
                "ImportExpression:not([source.type='Literal']), CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
              message:
                "Write the path as a plain string: lint cannot see where a computed one leads.",
            },
            ...(folder.startsWith("client/") ? [clientControlState] : []),
          ],
        },
      };
    }),
  ),
);

export default defineConfig([
  globalIgnores([".cache/typescript/", "**/.scratch/", "**/coverage/", "e2e/out-*/"]),
  { files: ["**/*.{ts,tsx,mts,cts,jsx}"], languageOptions: { parser: tseslint.parser } },
  { linterOptions: { noInlineConfig: true } },
  {
    files: ["server/**", "client/**", "shared/**"],
    ignores: importDirection.flatMap(({ files }) => files),
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Program",
          message:
            "This folder has no place in the import order: add it to sides in eslint.config.mjs.",
        },
      ],
    },
  },
  ...importDirection,
  { files: ["index.client.tsx"], rules: { "no-restricted-syntax": ["error", clientControlState] } },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    plugins: { comments: commentRules },
    rules: {
      "comments/no-history-comment": ["error", { repository: ownRepository }],
      "comments/no-separator-comment": "error",
      "comments/max-comment-lines": "error",
      "comments/no-history-title": ["error", { repository: ownRepository }],
    },
  },
]);

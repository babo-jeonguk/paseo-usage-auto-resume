import assert from "node:assert/strict";
import { test } from "node:test";
import { codexRoute } from "./codex-route";

const A = "https://a.example",
  B = "https://b.example";

// `opening` is saved with reservations, so its exact text must stay what earlier versions wrote.
const AT_A = "5224b8d23cc5bb9b85488acd4a74c927d6608ec0af7a8ca25a306e9c995dcee5";
const AT_B = "b9b554a1a63bdbba0b4fb46444c5124ecf8e49611e1c2e816e687a90515e3e9a";
const NOWHERE = "2dfd2d52735b1678a87a74efd47bc8dd478f3e7abe11e307e7283bc4d6fdcca7";
const OPENAI = "b0d1ba25ac7d83c2d2d6655b1ffa942919cdfc10c0e826c7b85d63945dd1a727";
const POOL = "bc536059e567e32763fed9d34c36481af0d8d08c5ecf1f80dd7b84590b3d860a";
const SPARE = "6a4d7f6ee735967d4604dd9696a241c3e1cf99f591141e3f1872051c31f47014";
test("a Codex configuration names one route, which sessions opened by earlier versions still match", () => {
  const native = { kind: "builtin", baseUrl: undefined, opening: "native", excludesLogin: false };
  const openai = (fields: Record<string, unknown>, top: Record<string, unknown> = {}) => ({
    ...top,
    model_providers: { openai: fields },
  });
  const pool = (name: string, fields: Record<string, unknown>) => ({
    model_provider: name,
    model_providers: { [name]: fields, other: { base_url: B } },
  });
  const cases: Array<[label: string, config: Record<string, unknown>, route: object]> = [
    ["nothing selected", {}, native],
    [
      "the built-in provider",
      { model_provider: "openai", model_providers: { pool: { base_url: A } } },
      native,
    ],
    ["a base URL only ChatGPT itself uses", { chatgpt_base_url: A }, native],
    [
      "a top-level base URL",
      { openai_base_url: A },
      { ...native, baseUrl: A, opening: `${AT_A}:${OPENAI}` },
    ],
    [
      "the built-in entry's base URL first",
      openai({ base_url: `${B}/` }, { openai_base_url: A }),
      { ...native, baseUrl: `${B}/`, opening: `${AT_B}:${OPENAI}`, excludesLogin: true },
    ],
    [
      "the built-in provider with a key of its own",
      openai({ env_key: "KEY" }),
      { ...native, excludesLogin: true },
    ],
    ["a selection that is no name", { model_provider: 7 }, { ...native, excludesLogin: true }],
    [
      "a custom provider",
      pool("pool", { base_url: A, env_key: "KEY" }),
      { kind: "custom", name: "pool", baseUrl: A, envKey: "KEY", opening: `${AT_A}:${POOL}` },
    ],
    [
      "another one at the same address",
      pool("spare", { base_url: A }),
      { kind: "custom", name: "spare", baseUrl: A, envKey: undefined, opening: `${AT_A}:${SPARE}` },
    ],
    [
      "a custom provider without an address",
      { model_provider: "pool", openai_base_url: A },
      {
        kind: "custom",
        name: "pool",
        baseUrl: undefined,
        envKey: undefined,
        opening: `${NOWHERE}:${POOL}`,
      },
    ],
  ];
  for (const [label, config, route] of cases) assert.deepEqual(codexRoute(config), route, label);
});

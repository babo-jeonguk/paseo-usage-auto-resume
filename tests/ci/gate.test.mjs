import assert from "node:assert/strict";
import { test } from "node:test";
import { gateProblems } from "./gate.mjs";

const expected = [
  { lane: "sdk-0.18.2-linux", platform: "linux", paseo: ["0.18.2"] },
  { lane: "bundle-linux", platform: "linux", paseo: ["0.18.2", "0.22.4"] },
];
const run = () => ({
  needs: {
    plan: { result: "success" },
    check: { result: "success" },
    "native-cli": { result: "success" },
  },
  expected,
  evidence: expected.map((item) => ({ ...item, sha: "head" })),
  sha: "head",
});

test("a run whose jobs passed and whose lanes all left evidence passes", () => {
  assert.deepEqual(gateProblems(run()), []);
});

for (const result of ["failure", "cancelled", "skipped"])
  test(`a job that ended as ${result} blocks`, () => {
    const changed = run();
    changed.needs.check.result = result;
    assert.deepEqual(gateProblems(changed), [`check: ${result}`]);
  });

for (const [name, change, problems] of [
  ["a lane without evidence", ({ evidence }) => evidence.pop(), ["bundle-linux: no evidence"]],
  [
    "evidence of a lane the plan does not have",
    ({ evidence }) => evidence.push({ lane: "other", sha: "head" }),
    ["other: unexpected evidence"],
  ],
  [
    "the same lane twice",
    ({ evidence }) => evidence.push(evidence[0]),
    ["sdk-0.18.2-linux: duplicate evidence"],
  ],
  [
    "evidence of another commit",
    ({ evidence }) => {
      evidence[0].sha = "older";
    },
    ["sdk-0.18.2-linux: evidence differs in sha"],
  ],
  [
    "evidence of another platform",
    ({ evidence }) => {
      evidence[0].platform = "win32";
    },
    ["sdk-0.18.2-linux: evidence differs in platform"],
  ],
  [
    "evidence that lacks a Paseo version",
    ({ evidence }) => {
      evidence[1].paseo = ["0.18.2"];
    },
    ["bundle-linux: evidence differs in paseo"],
  ],
])
  test(`${name} blocks`, () => {
    const changed = run();
    change(changed);
    assert.deepEqual(gateProblems(changed), problems);
  });

function withoutMacos(check, macosGate) {
  const changed = run();
  changed.expected = [
    ...expected,
    { lane: "sdk-0.22.4-darwin", platform: "darwin", paseo: ["0.22.4"] },
  ];
  changed.needs.check.result = check;
  return { ...changed, macosGate };
}

test("a macOS lane without a runner may be missing once the macOS decision passed", () => {
  const changed = withoutMacos("abandoned", "success");
  changed.expected.push({ lane: "bundle-darwin", platform: "darwin", paseo: ["0.18.2", "0.22.4"] });
  assert.deepEqual(gateProblems(changed), []);
  changed.needs.check.result = "success";
  assert.deepEqual(gateProblems(changed), [
    "sdk-0.22.4-darwin: no evidence",
    "bundle-darwin: no evidence",
  ]);
});

for (const [name, changed, problems] of [
  [
    "the macOS decision failed",
    withoutMacos("abandoned", "failure"),
    ["check: abandoned", "sdk-0.22.4-darwin: no evidence"],
  ],
  [
    "every check job passed",
    withoutMacos("success", "success"),
    ["sdk-0.22.4-darwin: no evidence"],
  ],
])
  test(`a missing macOS lane blocks when ${name}`, () =>
    assert.deepEqual(gateProblems(changed), problems));

for (const [name, change, problems] of [
  [
    "another job that failed",
    ({ needs }) => {
      needs["native-cli"] = { result: "failure" };
    },
    ["native-cli: failure"],
  ],
  [
    "another lane without evidence",
    ({ evidence }) => evidence.shift(),
    ["sdk-0.18.2-linux: no evidence"],
  ],
])
  test(`${name} blocks while macOS is missing`, () => {
    const changed = withoutMacos("abandoned", "success");
    change(changed);
    assert.deepEqual(gateProblems(changed), problems);
  });

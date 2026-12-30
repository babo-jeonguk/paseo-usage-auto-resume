import assert from "node:assert/strict";
import { test } from "node:test";
import { placement } from "./placement.mjs";

test("all runners cover the newest stable pin even when pins arrive out of order", () => {
  const { jobs, oldest, newest, second } = placement(["0.9.0", "0.11.0-beta.1", "0.10.0", "0.8.0"]);
  assert.deepEqual([oldest, second, newest], ["0.8.0", "0.9.0", "0.10.0"]);
  const versions = (os) =>
    jobs
      .filter((job) => job.os === os)
      .map((job) => job.paseo)
      .sort();
  assert.deepEqual(versions("ubuntu-24.04"), ["0.10.0", "0.8.0", "0.9.0"]);
  assert.deepEqual(versions("windows-latest"), ["0.10.0", "0.8.0", "0.9.0"]);
  assert.deepEqual(versions("macos-latest"), ["0.10.0"]);
});

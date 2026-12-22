import assert from "node:assert/strict";
import { test } from "node:test";
import { charactersLeft } from "./characters-left";

test("the characters left show only near the limit", () => {
  assert.equal(charactersLeft(0, 2000), null);
  assert.equal(charactersLeft(1800, 2000), null);
  assert.equal(charactersLeft(1801, 2000), "199 characters left");
  assert.equal(charactersLeft(1999, 2000), "1 character left");
  assert.equal(charactersLeft(2000, 2000), "0 characters left");
  assert.equal(charactersLeft(3601, 4000), "399 characters left");
});

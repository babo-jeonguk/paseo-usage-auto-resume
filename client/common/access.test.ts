import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { isDenied, readOrDenied } from "./access";

const refusal = () =>
  Object.assign(new Error("refused"), {
    code: "access_denied",
    requestId: "r",
    userMessage: "refused",
  });

test("a refused read takes the place of what was read before, is asked once, and a later read brings rows back", async (t) => {
  const client = new QueryClient();
  t.after(() => client.clear());
  let asked = 0;
  let answer = async (): Promise<string[]> => ["private"];
  const read = () =>
    client.fetchQuery({
      queryKey: ["rows"],
      retry: 3,
      retryDelay: 0,
      queryFn: () =>
        readOrDenied(() => {
          asked += 1;
          return answer();
        }),
    });
  assert.deepEqual(await read(), ["private"]);
  asked = 0;
  answer = async () => {
    throw refusal();
  };
  assert.equal(isDenied(await read()), true);
  assert.equal(asked, 1);
  assert.equal(isDenied(client.getQueryData(["rows"])), true);
  answer = async () => {
    throw new Error("offline");
  };
  await assert.rejects(read(), /offline/);
  assert.equal(isDenied(client.getQueryData(["rows"])), true, "a failed read brings nothing back");
  answer = async () => [];
  const rows = await read();
  assert.deepEqual([rows, isDenied(rows), isDenied(undefined)], [[], false, false]);
});

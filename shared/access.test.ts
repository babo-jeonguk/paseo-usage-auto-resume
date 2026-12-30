import assert from "node:assert/strict";
import { test } from "node:test";
import { accessDenied } from "./access";

const reply = (code: string, userMessage = "refused") =>
  Object.assign(new Error("rpc failed"), { code, userMessage, requestId: "request" });

test("only Paseo's own reply, or this plugin's server repeating it, says that access was refused", () => {
  const refused = reply("access_denied");
  for (const error of [
    refused,
    reply("handler_error", "Request failed: USAGE_AUTO_RESUME_ACCESS_DENIED"),
    Object.assign(new Error("subscription closed"), { code: "forbidden", cause: refused }),
  ])
    assert.equal(accessDenied(error), true, error.message);
  for (const error of [
    new Error("access_denied"),
    Object.assign(new Error("no reply"), { code: "access_denied" }),
    reply("handler_error", "Request failed: access denied"),
    Object.assign(new Error("subscription closed"), {
      code: "forbidden",
      cause: new Error("lost"),
    }),
    Object.assign(new Error("lost"), { name: "DaemonConnectionError" }),
    "access_denied",
  ])
    assert.equal(accessDenied(error), false, String(error));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../../shared/settings";
import type { AssessedRoute } from "../session/session-freshness";
import { forGatewayCheck } from "./account-request";
import { createGatewayTrust } from "./gateway-trust";

const trusting: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, trustedGateways: { work: { cli: "codex", urls: ["https://a.example"] } } };
const later: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, trustedGateways: { work: { cli: "codex", urls: ["https://b.example"] } } };

test("an account request takes the URLs of one read and asks each time whether that read and the session still hold", async () => {
  for (const purpose of [{ for: "planning", observed: true }, { for: "delivery", identity: undefined }] as const) {
    for (const lost of ["session", "trust"] as const) {
      const trust = createGatewayTrust(async () => trusting);
      const read = await trust.read("work");
      assert.ok(read);
      let holds = true;
      const session: AssessedRoute = { launch: undefined, tokens: undefined, holds: () => holds };
      const request = forGatewayCheck(read, session, purpose);
      const { holds: allowed, ...context } = request.gatewayContext;
      assert.equal(request.session, session);
      assert.deepEqual(context, purpose);
      assert.equal(allowed(), true);
      if (lost === "session") holds = false;
      else trust.observe(later);
      assert.equal(allowed(), false, lost);
      assert.deepEqual(request.trustedGateways, trusting.trustedGateways, "the URLs stay those of the read that `holds` asks about");
      if (lost === "session") holds = true;
      else trust.observe(trusting);
      assert.equal(allowed(), lost === "session", "trust given again is not the trust that was read");
    }
  }
});

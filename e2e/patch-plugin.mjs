function accountReader({ seats, control }) {
  return [
    'import { createSubscriptionReader } from "./server/accounts/subscription";',
    'import { codexSnapshot } from "./server/accounts/codex-app-server";',
    "const seats = " + JSON.stringify(seats) + ";",
    "const fixtureReader = createSubscriptionReader({",
    "  codex: async (binary, args, options) => {",
    "    const real = await codexSnapshot(binary, args, options);",
    "    const cfg = real.config as { config?: { model_provider?: unknown } } | null;",
    "    const seat = seats.find(s => s.dir === real.home && s.dir === options.env.CODEX_HOME);",
    '    if (!seat || cfg?.config?.model_provider !== seat.route) throw new Error("unexpected fixture home or model provider");',
    '    return { ...real, account: { account: { type: "chatgpt", email: seat.email } },',
    '      config: { config: { model_provider: "openai" } }, authStatus: { authMethod: "chatgpt" } };',
    "  },",
    "  fetch: async (url, init) => {",
    '    if (String(url) !== "https://chatgpt.com/backend-api/wham/usage") throw new Error("unexpected fixture URL");',
    "    const headers = new Headers(init?.headers);",
    '    const seat = seats.find(s => headers.get("ChatGPT-Account-Id") === s.workspace && headers.get("Authorization") === "Bearer " + s.access);',
    '    if (!seat) throw new Error("unexpected fixture credentials");',
    "    const state = JSON.parse(readFileSync(" +
      JSON.stringify(control) +
      ', "utf8"))[seat.workspace];',
    "    return new Response(JSON.stringify({ account_id: seat.workspace, rate_limit: { primary_window: {",
    "      used_percent: state.used, reset_at: state.reset } } }), { status: 200 });",
    "  },",
    "});",
  ].join("\n");
}

export function patchEntry(source, { usage: controlFile, sending: sendingFile }, accounts) {
  if (source.includes("fixtureReader")) {
    if (accounts) throw new Error("the native-account check needs the original entry");
    return source;
  }
  const reader = accounts
    ? accountReader(accounts)
    : `// E2E fixture: the account/usage check reads ${JSON.stringify(controlFile)}; everything else is the real entry.
// A resumer asks with one request; up to v1.4.6 it passed the CLI as the third argument.
const fixtureReader = async (request: { source?: string }, _agent?: unknown, third?: string) => {
  const source = third ?? request.source;
  if (!source) throw new Error("e2e fixture: the account check names no CLI");
  const f = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, "utf8"));
  if (source === "antigravity") return { auth: "subscription", status: "ready" } as const;
  if (f.usage === "limited") return { auth: "subscription", status: "limited", identity: "fixture", windows: [{ id: "five_hour", usedPct: 100, resetAt: f.until ?? null }] } as const;
  if (f.usage === "auth") return { auth: "unknown", status: "unknown" } as const;
  return { auth: "subscription", status: "ready", identity: "fixture" } as const;
};`;
  let out = source.replace(
    'import { createResumer } from "./server/resumer";',
    () => `import { createResumer } from "./server/resumer";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
${reader}
// E2E fixture: ${JSON.stringify(sendingFile)} exists while a claimed send is not recorded yet; the fake model waits for it.
const sending = new Set<string>();
let shown: boolean | null = null;
const showSending = () => {
  if (shown === sending.size > 0) return;
  shown = sending.size > 0;
  // The row is stored by now, so a marker that fails must not fail the save. The run fails on this line in its log instead.
  try { if (shown) writeFileSync(${JSON.stringify(sendingFile)}, ""); else rmSync(${JSON.stringify(sendingFile)}, { force: true }); }
  catch (error) { console.error("[usage-auto-resume] e2e fixture: the send marker failed", String(error)); }
};
showSending();
const observed = (store: ReturnType<typeof createJobStore>): ReturnType<typeof createJobStore> => ({
  ...store,
  update: async (agentId, change) => {
    const row = await store.update(agentId, change);
    if (row?.state === "sending") sending.add(agentId); else sending.delete(agentId);
    showSending();
    return row;
  },
});`,
  );
  out = out.replace(
    /store: (createJobStore\([^)]*\)),/,
    (_match, store) => `store: observed(${store}),\n    readSubscription: fixtureReader as never,`,
  );
  out = out.replace(
    /(?:server\.addHook\("agent\.turn\.after",\s*async|server\.on\("agent\.turn_ended",)\s*\(event, \{ paseo \}\) => \{/,
    (match) =>
      `${match}\n      console.log("[usage-auto-resume] e2e-probe turn_ended agent=" + event.agent.id + " outcome=" + event.outcome.kind + " timeline.length=" + (Array.isArray((event as { timeline?: unknown[] }).timeline) ? (event as { timeline: unknown[] }).timeline.length : "absent"));`,
  );
  // Entries up to v1.4.6 pass the hook's API; later ones pass what they bound it to.
  out = out.replace(
    /void resumer\.onTurnEnded\(event, (?:paseo|host)\)\.catch\(report\);/,
    (match) =>
      `console.log("[usage-auto-resume] e2e-outcome " + JSON.stringify({ agentId: event.agent.id, sending: sending.has(event.agent.id), outcome: event.outcome }));\n      ${match}`,
  );
  if (
    !["store: observed(", "readSubscription: fixtureReader", "e2e-probe", "e2e-outcome"].every(
      (marker) => out.includes(marker),
    )
  )
    throw new Error("entry patch failed");
  return out;
}

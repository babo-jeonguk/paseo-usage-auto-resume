export function patchEntry(source, { usage: controlFile, sending: sendingFile }) {
  if (source.includes('fixtureReader')) return source;
  let out = source.replace('import { createResumer } from "./server/resumer";', `import { createResumer } from "./server/resumer";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
// E2E fixture: the account/usage check reads ${JSON.stringify(controlFile)}; everything else is the real entry.
// A resumer asks with one request; up to v1.4.6 it passed the CLI as the third argument.
const fixtureReader = async (request: { source?: string }, _agent?: unknown, third?: string) => {
  const source = third ?? request.source;
  if (!source) throw new Error("e2e fixture: the account check names no CLI");
  const f = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, "utf8"));
  if (source === "antigravity") return { auth: "subscription", status: "ready" } as const;
  if (f.usage === "limited") return { auth: "subscription", status: "limited", identity: "fixture", windows: [{ id: "five_hour", usedPct: 100, resetAt: f.until ?? null }] } as const;
  if (f.usage === "auth") return { auth: "unknown", status: "unknown" } as const;
  return { auth: "subscription", status: "ready", identity: "fixture" } as const;
};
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
});`);
  out = out.replace(/store: (createJobStore\([^)]*\)),/, (_match, store) => `store: observed(${store}),\n    readSubscription: fixtureReader as never,`);
  out = out.replace(/(?:server\.addHook\("agent\.turn\.after",\s*async|server\.on\("agent\.turn_ended",)\s*\(event, \{ paseo \}\) => \{/, (match) =>
    `${match}\n      console.log("[usage-auto-resume] e2e-probe turn_ended agent=" + event.agent.id + " outcome=" + event.outcome.kind + " timeline.length=" + (Array.isArray((event as { timeline?: unknown[] }).timeline) ? (event as { timeline: unknown[] }).timeline.length : "absent"));`);
  // Entries up to v1.4.6 pass the hook's API; later ones pass what they bound it to.
  out = out.replace(/void resumer\.onTurnEnded\(event, (?:paseo|host)\)\.catch\(report\);/, (match) =>
    `console.log("[usage-auto-resume] e2e-outcome " + JSON.stringify({ agentId: event.agent.id, sending: sending.has(event.agent.id), outcome: event.outcome }));\n      ${match}`);
  if (!['store: observed(', 'readSubscription: fixtureReader', 'e2e-probe', 'e2e-outcome'].every((marker) => out.includes(marker))) throw new Error('entry patch failed');
  return out;
}

// Observe the request at the host boundary. A successful navigation alone cannot tell us whether filters were reset.
// COMPAT(focusHost): added in v0.17.0, remove `supported` once floor >= v0.17.0.
export function patchNavigation(source) {
  const registration = 'Component: AutoResumeScreen';
  if (!source.includes(registration)) throw new Error('Auto Resume screen registration not found');
  return source.replace(registration, `Component: (props) => {
    const { navigation } = props;
    return <AutoResumeScreen {...props} navigation={navigation && {
      ...navigation,
      openAgent(input) {
        console.log("e2e-open " + JSON.stringify({ supported: navigation.supportsFocusHost === true, input }));
        return navigation.openAgent(input);
      },
    }} />;
  }`);
}

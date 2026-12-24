import type { Paseo } from "./paseo";
import { subscriptionModel, type PaseoAgent } from "./paseo-types";
import { trustedUrls, type TrustedGateways, type UsageSource } from "../shared/settings";
import { cliFor, providerLaunch } from "./provider-config";
import { createOpenCodeUsageReader } from "./opencode-usage";
import { unknownCheck, type SubscriptionCheck } from "./quota";
import { throwIfConnectionClosed } from "./connection";
import { applyLaunch, type CheckedLaunch, type LaunchTokens } from "./session-launch";
import { createCodexCheck, type CodexDeps } from "./codex-usage";
import { createClaudeCheck, type ClaudeDeps } from "./claude-usage";
import { apiCheck, type NativeRequest, type GatewayContext } from "./native-check";

export type SubscriptionReader = (
  paseo: Pick<Paseo, "configuration">, agent: PaseoAgent, source: UsageSource, at: Date, launch?: CheckedLaunch,
  mode?: "identity" | "usage", tokens?: LaunchTokens, trustedGateways?: TrustedGateways, gatewayContext?: GatewayContext,
) => Promise<SubscriptionCheck>;

/** Uses native status and read-only endpoints; never requests model turns or token refresh. */
export function createSubscriptionReader(deps: CodexDeps & ClaudeDeps = {}): SubscriptionReader {
  const checkCodex = createCodexCheck(deps);
  const checkClaude = createClaudeCheck(deps);
  const readOpenCodeUsage = createOpenCodeUsageReader({ fetch: deps.fetch });

  return async (paseo, agent, source, at, launch, mode = "usage", tokens, trustedGateways, gatewayContext) => {
    try {
      const { config } = await paseo.configuration();
      // The caller's source came from an earlier config read; this one decides the launch and the probe.
      const cli = cliFor(config, agent.provider);
      if (cli !== source) return { ...unknownCheck(), cliChanged: { to: cli } };
      const runtime = providerLaunch(config, agent.provider);
      // A missed session-open hook (a session opened before this plugin loaded) leaves the daemon
      // and provider environment, as v1.2.0 used; only values other session-open hooks add are unseen.
      const env = applyLaunch({ ...process.env, ...runtime.env }, launch, tokens);
      // Status probes must not claim a running runtime proxy or inherit a parent Claude session.
      for (const key of Object.keys(env)) if (key.startsWith("RUNTIME_PROXY_") || ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_AGENT_SDK_VERSION"].includes(key)) delete env[key];
      switch (source) {
        case "opencode":
          // OpenCode routes by its selected model and reads its own SQLite data; the API-key checks
          // below describe the other CLIs' environments, not this one.
          return await readOpenCodeUsage(
            { env },
            { id: agent.id, model: subscriptionModel(agent), sessionId: agent.runtimeInfo?.sessionId ?? null },
            at, mode,
          );
        case "antigravity":
          // Antigravity has no quota probe or account identity. API routes are excluded here, an
          // unreadable config waits for verification, and otherwise the notice decides.
          if (env.GEMINI_API_KEY || env.AGY_ADC_AUTH || env.GOOGLE_GEMINI_BASE_URL) return apiCheck();
          return { auth: "subscription", status: "ready" };
        case "codex":
        case "claude": {
          const model = subscriptionModel(agent);
          const options = { cwd: agent.cwd, env };
          const command = runtime.command ?? [source];
          // A configured one-command launcher can answer the same native status protocol. Arbitrary
          // command arguments are ambiguous.
          if (command.length !== 1) return unknownCheck();
          const binary = command[0]!;
          const request: NativeRequest = { binary, options, model, at, mode,
            trusted: trustedUrls(trustedGateways, agent.provider, source), openedRoute: launch?.route, uncertain: launch?.uncertain, ownUrl: launch?.fingerprints?.ANTHROPIC_BASE_URL, gatewayContext };
          if (source === "codex") return await checkCodex(request);
          return await checkClaude(request);
        }
      }
    } catch (error) {
      // stderr and API bodies can contain credentials. Log neither. A closed daemon connection
      // is not an unreadable account: the caller stops instead of treating it as unknown.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };
}

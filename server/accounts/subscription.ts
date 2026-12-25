import type { SubscriptionReader } from "./account-request";
import { subscriptionModel } from "../paseo/paseo-types";
import { trustedUrls } from "../../shared/settings";
import { cliFor, providerLaunch } from "./provider-config";
import { createOpenCodeUsageReader } from "./opencode-usage";
import { unknownCheck } from "./quota";
import { throwIfConnectionClosed } from "../paseo/connection";
import { applyLaunch } from "../session/session-launch";
import { createCodexCheck, type CodexDeps } from "./codex-usage";
import { createClaudeCheck, type ClaudeDeps } from "./claude-usage";
import { apiCheck, type NativeRequest } from "./native-check";

export function createSubscriptionReader(deps: CodexDeps & ClaudeDeps = {}): SubscriptionReader {
  const checkCodex = createCodexCheck(deps);
  const checkClaude = createClaudeCheck(deps);
  const readOpenCodeUsage = createOpenCodeUsageReader({ fetch: deps.fetch });

  return async ({ paseo, agent, source, at, session, mode = "usage", trustedGateways, gatewayContext }) => {
    try {
      const launch = session?.launch;
      const { config } = await paseo.configuration();
      // The caller's source came from an earlier config read; this one decides the launch and the probe.
      const cli = cliFor(config, agent.provider);
      if (cli !== source) return { ...unknownCheck(), cliChanged: { to: cli } };
      const runtime = providerLaunch(config, agent.provider);
      const env = applyLaunch({ ...process.env, ...runtime.env }, launch, session?.tokens);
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
          if (env.GEMINI_API_KEY || env.AGY_ADC_AUTH || env.GOOGLE_GEMINI_BASE_URL) return apiCheck();
          return { auth: "subscription", status: "ready" };
        case "codex":
        case "claude": {
          const model = subscriptionModel(agent);
          const options = { cwd: agent.cwd, env };
          const command = runtime.command ?? [source];
          // A launcher with arguments of its own is ambiguous.
          if (command.length !== 1) return unknownCheck();
          const binary = command[0]!;
          const request: NativeRequest = { binary, options, model, at, mode,
            trusted: trustedUrls(trustedGateways, agent.provider, source), openedRoute: launch?.route, uncertain: session?.uncertain, ownUrl: launch?.fingerprints?.ANTHROPIC_BASE_URL, gatewayContext };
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

import type { SubscriptionReader } from "./account-request";
import { subscriptionModel } from "../paseo/paseo-types";
import { trustedUrls } from "../../shared/settings";
import { cliFor, providerLaunch, storedClaudeCredential } from "./provider-config";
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
      // The CLI must be looked up again in this configuration: `source` came from an earlier read, and the provider may
      // have been switched to another CLI since, whose login would then be checked instead.
      const cli = cliFor(config, agent.provider);
      if (cli !== source) return { ...unknownCheck(), cliChanged: { to: cli } };
      const runtime = providerLaunch(config, agent.provider);
      const env = applyLaunch(runtime.env, launch, session?.tokens);
      // Status probes must not claim a running runtime proxy or inherit a parent Claude session.
      for (const key of Object.keys(env)) if (key.startsWith("RUNTIME_PROXY_") || ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_AGENT_SDK_VERSION"].includes(key)) delete env[key];
      switch (source) {
        case "opencode":
          // No API-key check may run for OpenCode: it takes the route from the selected model and the credential from
          // its own data, so keys in the environment say nothing about its billing.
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
          if (source === "codex" && runtime.account?.source === "api_key") return apiCheck();
          // With a command of several words, such as a wrapper with its own arguments, it is unknown which CLI and
          // login the agent runs on.
          if (command.length !== 1) return runtime.account?.source === "api_key" ? apiCheck() : unknownCheck();
          const binary = command[0]!;
          const request: NativeRequest = { binary, options, model, at, mode,
            trusted: trustedUrls(trustedGateways, agent.provider, source), openedRoute: launch?.route, uncertain: session?.uncertain, ownUrl: launch?.fingerprints?.ANTHROPIC_BASE_URL, gatewayContext };
          if (source === "codex") return await checkCodex(request);
          return await checkClaude(request, runtime.account && {
            provider: agent.provider, account: runtime.account,
            stored: () => storedClaudeCredential(paseo, config, agent.provider, runtime.account?.source === "api_key" ? "api_key" : "oauth_token"),
          });
        }
      }
    } catch (error) {
      // `error` must not be logged: it can hold a CLI's stderr or an API answer, and both can contain credentials.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };
}

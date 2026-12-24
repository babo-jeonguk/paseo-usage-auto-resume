import { talkToCli } from "./cli-launch";
import type { CodexConfigReader } from "./codex-route";
import { READ_TIMEOUT_MS, record } from "./usage-read";

// The two conversations the plugin has with Codex's app-server: the configuration alone, and all that
// an account check needs, each in an app-server session of its own.

/** Codex auth methods that name an access token rather than a saved ChatGPT login. */
export const ACCESS_TOKEN_METHODS: readonly string[] = ["personalAccessToken", "agentIdentity"];

const INITIALIZE = { id: 1, method: "initialize", params: { clientInfo: { name: "usage_auto_resume_status", version: "1.0" } } };

/** How long reading the configuration of a session being opened may take. */
const CONFIG_TIMEOUT_MS = 10_000;

/** Reads only the configuration in effect, in an app-server session of its own; no account, login or usage is asked for. */
export const readCodexConfig: CodexConfigReader = (command, args, options) =>
  talkToCli<Record<string, unknown>>(command, [...args, "app-server", "--stdio"],
    { ...options, timeoutMs: CONFIG_TIMEOUT_MS, maxBytes: 2_000_000 }, INITIALIZE,
    (frame, send) => {
      if (frame.id !== 1 && frame.id !== 2) return undefined;
      if (frame.error) throw new Error("Unsupported status");
      if (frame.id === 2) return record(frame.result);
      send({ method: "initialized" });
      send({ id: 2, method: "config/read", params: { cwd: options.cwd, includeLayers: false } });
      return undefined;
    });

export interface CodexSnapshot {
  account: unknown;
  config: unknown;
  /** `codexHome` from the initialize response, where this Codex keeps its login. */
  home?: unknown;
  /** `getAuthStatus` without tokens; undefined when Codex refused it. */
  authStatus?: unknown;
  /** `account/rateLimits/read`, asked only of an access token; undefined when refused. */
  rateLimits?: unknown;
}

/**
 * Read configuration, account and auth method without creating a thread or refreshing the login,
 * all in one app-server session; an access token also gets its rate limits there. Loading a
 * legacy agent-identity token registers an agent task, as the agent's own runs do.
 */
export function codexSnapshot(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<CodexSnapshot> {
  const responses = new Map<number, unknown>();
  // Requests a Codex may refuse: their answer is read as missing, never as a failed probe.
  const optional = new Set([4, 5]);
  let wanted = [2, 3, 4];
  return talkToCli<CodexSnapshot>(command, [...args, "app-server", "--stdio"],
    { ...options, timeoutMs: READ_TIMEOUT_MS, maxBytes: 2_000_000 },
    INITIALIZE,
    (frame, send) => {
      if (typeof frame.id !== "number") return undefined;
      if (frame.error && !optional.has(frame.id)) throw new Error("Unsupported status");
      responses.set(frame.id, frame.error ? undefined : frame.result);
      if (frame.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken: false } });
        send({ id: 3, method: "config/read", params: { cwd: options.cwd, includeLayers: false } });
        send({ id: 4, method: "getAuthStatus", params: { includeToken: false, refreshToken: false } });
      }
      if (frame.id === 4 && ACCESS_TOKEN_METHODS.includes(record(frame.result).authMethod as string)) {
        wanted = [...wanted, 5];
        send({ id: 5, method: "account/rateLimits/read" });
      }
      if (!wanted.every((id) => responses.has(id))) return undefined;
      return {
        account: responses.get(2), config: responses.get(3), home: record(responses.get(1)).codexHome,
        authStatus: responses.get(4), rateLimits: responses.get(5),
      };
    });
}

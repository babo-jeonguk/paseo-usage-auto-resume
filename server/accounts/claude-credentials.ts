import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cliHome } from "./cli-launch";

interface ClaudeCredentials {
  accessToken: string;
  expiresAt?: number;
}
export type ClaudeCredentialReader = (
  env: NodeJS.ProcessEnv,
  configDirectory?: string,
) => Promise<ClaudeCredentials | null>;

const exec = promisify(execFile);
const SERVICE = "Claude Code-credentials";

function credentials(raw: string): ClaudeCredentials | null {
  try {
    const oauth = JSON.parse(raw)?.claudeAiOauth;
    if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return null;
    return {
      accessToken: oauth.accessToken,
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Storage contract: https://code.claude.com/docs/en/authentication#credential-management
 * Lookup reference: Paseo v0.12.0 plugins/claude-usage-source/server/usage.ts. The secure-storage override and the NFC
 * suffix also match Claude Code 2.1.303's native selector.
 */
export function createClaudeCredentialReader(
  deps: {
    platform?: NodeJS.Platform;
    runSecurity?: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
    readFile?: (path: string) => Promise<string>;
  } = {},
): ClaudeCredentialReader {
  const platform = deps.platform ?? process.platform;
  const read = deps.readFile ?? ((path: string) => readFile(path, "utf8"));
  const runSecurity =
    deps.runSecurity ??
    (async (args, env) =>
      (await exec("/usr/bin/security", args, { env, timeout: 2_000, maxBuffer: 1_048_576 }))
        .stdout);

  return async (env, configDirectory) => {
    const override = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
    const directory = override?.normalize("NFC");
    if (platform === "darwin") {
      const service =
        SERVICE +
        (directory ? `-${createHash("sha256").update(directory).digest("hex").slice(0, 8)}` : "");
      let username: string;
      try {
        username = env.USER || userInfo().username;
      } catch {
        username = "claude-code-user";
      }
      const account = /^[a-zA-Z0-9._-]+$/.test(username) ? username : "claude-code-user";
      for (const selector of [["-a", account], []]) {
        try {
          const found = credentials(
            await runSecurity(["find-generic-password", ...selector, "-w", "-s", service], env),
          );
          if (found) return found;
        } catch {
          /* A locked keychain, a refused access or a missing entry must not end the lookup: the second search, which names no account, or `.credentials.json` may still find the login. */
        }
      }
    }
    const reported = override === undefined ? configDirectory?.normalize("NFC") : undefined;
    const store = directory || reported || join(cliHome(env, platform), ".claude");
    try {
      return credentials(await read(join(store, ".credentials.json")));
    } catch {
      return null;
    }
  };
}

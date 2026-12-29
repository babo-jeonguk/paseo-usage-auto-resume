import { join } from "node:path";
import { normalizeGatewayUrl, type UsageSource } from "../../shared/settings";
import { compareSelections, fingerprint, PLAIN_SELECTION, PLACEHOLDER, routeFingerprint, UNREAD_SELECTION, UNSEEN_SELECTION, UNCLASSIFIED_SELECTION } from "../session/session-launch";
import type { SessionRoute } from "../session/session-freshness";
import type { GatewayContext } from "./account-request";
import { cliHome } from "./cli-launch";
import type { ClaudeRoute } from "./claude-route";
import { identityOf } from "./native-check";
import type { ProviderLaunch } from "./provider-config";

function route(raw: string | undefined, own?: string): string | null {
  if (!raw) return null;
  if (raw === PLACEHOLDER) return own ?? "set";
  return !/[?#]/.test(raw) && normalizeGatewayUrl(raw) ? routeFingerprint(raw) : "invalid";
}

export function selectedAccount(
  provider: string, cli: UsageSource, launch: ProviderLaunch, env: NodeJS.ProcessEnv,
  claude?: ClaudeRoute, ownUrl?: string,
): string {
  const account = launch.account;
  if (!account) return PLAIN_SELECTION;
  const command = launch.command ?? [cli];
  if (command.length !== 1) return UNREAD_SELECTION;
  // This is the existing, explicitly supplied automation-token channel, never a Paseo or settings-file secret.
  const automationName = cli === "codex" ? "CODEX_ACCESS_TOKEN" : claude?.credential === "visible-token" ? "CLAUDE_CODE_OAUTH_TOKEN" : undefined;
  const visible = automationName && env[automationName];
  const automation = visible && automationName
    ? visible === PLACEHOLDER ? "unavailable" : fingerprint(automationName, visible) : null;
  const home = cliHome(env);
  const coordinates = cli === "claude" ? [
    env.CLAUDE_CONFIG_DIR ?? null, env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? null,
    env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    (env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR) || join(home, ".claude"),
    route(claude?.url, ownUrl), claude?.credential,
  ] : [
    env.CODEX_HOME ?? null, env.CODEX_HOME || join(home, ".codex"),
    // An explicit Codex URL is always external. The session schema deliberately stores presence only for it.
    !!env.OPENAI_BASE_URL,
  ];
  return identityOf("paseo/selected-account/v1", provider, cli, command[0],
    account.source, account.configuredDir ?? null, route(account.configuredUrl), automation, ...coordinates);
}

type AccountSource = NonNullable<ProviderLaunch["account"]>["source"];

const addedEvidence = (selection: string | undefined) =>
  selection !== undefined && selection !== PLAIN_SELECTION && selection !== UNCLASSIFIED_SELECTION;

function openingSelection(session: SessionRoute | undefined): string | undefined {
  const selection = session?.launch?.selection;
  return selection === UNCLASSIFIED_SELECTION ? UNREAD_SELECTION : selection;
}

export function stopEvidence(
  added: boolean, session: SessionRoute | undefined, context: GatewayContext | undefined,
  accountSource?: AccountSource, current = UNREAD_SELECTION,
): { stopSelection?: string } {
  if (context?.for !== "planning" || (!added && !addedEvidence(session?.launch?.selection))) return {};
  const opening = openingSelection(session);
  if (opening !== undefined) return { stopSelection: opening };
  if (session?.uncertain) return { stopSelection: UNREAD_SELECTION };
  if (accountSource === "cli_login") {
    // Pin the selection for the reopen's login; this is not evidence of an observed opening.
    return current === UNREAD_SELECTION ? {} : { stopSelection: current };
  }
  return accountSource === undefined ? {} : { stopSelection: UNSEEN_SELECTION };
}

export function accountEvidence(
  current: string, session: SessionRoute | undefined, context: GatewayContext | undefined,
  accountSource: AccountSource | undefined,
): { admission: "check" | "wait" | "changed"; stopSelection?: string } {
  const stop = context?.for === "delivery" ? context.stopSelection : undefined;
  // For providers without instance settings, preserve the previous route and account rules.
  if (current === PLAIN_SELECTION && !addedEvidence(session?.launch?.selection) && stop === undefined)
    return { admission: "check" };

  const opening = openingSelection(session);
  const pin = stopEvidence(current !== PLAIN_SELECTION, session, context, accountSource, current);
  if (session?.uncertain || current === UNREAD_SELECTION || opening === UNREAD_SELECTION ||
      stop === UNREAD_SELECTION || stop === UNSEEN_SELECTION)
    return { admission: "wait", ...pin };

  if (compareSelections(opening, current) === "different" || compareSelections(stop, current) === "different")
    return { admission: "changed", ...pin };

  // A direct CLI login may recover a missing opening. Gateway and API routes are still
  // classified by their native readers; this is not permission to bind a gateway.
  if (accountSource === "cli_login") return { admission: "check", ...pin };

  if (context?.for === "delivery") {
    // Old rows with a known identity still have the legacy identity check, but an
    // unbound row cannot acquire a typed-token or gateway binding on delivery.
    return context.identity ? { admission: "check", ...pin } : { admission: "wait", ...pin };
  }
  if (!opening || (context?.for === "planning" && !context.observed))
    return { admission: "wait", ...pin };
  return { admission: "check", ...pin };
}

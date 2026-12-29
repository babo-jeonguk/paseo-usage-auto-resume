import { join } from "node:path";
import { normalizeGatewayUrl, type UsageSource } from "../../shared/settings";
import {
  compareSelections, fingerprint, isAddedSelection, isSelectionDigest, isUnavailableSelection,
  PLAIN_SELECTION, PLACEHOLDER, routeFingerprint, selectedAtOpening, UNREAD_SELECTION, UNSEEN_SELECTION,
} from "../session/session-launch";
import type { SessionRoute } from "../session/session-freshness";
import type { GatewayContext } from "./account-request";
import { cliHome } from "./cli-launch";
import { claudeBilling, type ClaudeRoute, type ClaudeInspection } from "./claude-route";
import { apiCheck, identityOf, type NativeRequest } from "./native-check";
import { onGateway, unknownCheck, type SubscriptionCheck } from "./quota";
import { isExecutableOnlyCommand, type ProviderLaunch } from "./provider-config";
import { throwIfConnectionClosed } from "../paseo/connection";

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
  if (!isExecutableOnlyCommand(command)) return UNREAD_SELECTION;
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
type NativeSource = "claude" | "codex";

const openingSelection = (session: SessionRoute | undefined) =>
  selectedAtOpening(session?.launch?.selection);

type StopPin = Pick<SubscriptionCheck, "stopSelection">;

export function stopEvidence(
  added: boolean, session: SessionRoute | undefined, context: GatewayContext | undefined,
  accountSource?: AccountSource, current = UNREAD_SELECTION,
): StopPin {
  if (context?.for !== "planning" || (!added && !isAddedSelection(session?.launch?.selection))) return {};
  const opening = openingSelection(session);
  if (opening !== undefined) return { stopSelection: opening };
  if (session?.uncertain) return { stopSelection: UNREAD_SELECTION };
  if (accountSource === "cli_login") {
    // Pin the selection for the reopen's login; this is not evidence of an observed opening.
    return isSelectionDigest(current) ? { stopSelection: current } : {};
  }
  return accountSource === undefined ? {} : { stopSelection: UNSEEN_SELECTION };
}

export type Inspection =
  | { kind: "codex" }
  | { kind: "claude"; current: ClaudeRoute; billing: ClaudeInspection };

type ConfiguredRoute = Inspection | { kind: "api" } | { kind: "unavailable" };

interface Reading {
  provider: string;
  source: NativeSource;
  launch: ProviderLaunch;
  request: NativeRequest;
  session: SessionRoute | undefined;
  claude: ClaudeRoute | undefined;
}

/** Classify only what the configured launch establishes without an account or usage probe. */
function configuredRoute({ source, launch, request, claude }: Reading): ConfiguredRoute {
  const account = launch.account;
  // With a command of several words, such as a wrapper with its own arguments, it is unknown which CLI and login the
  // agent runs on.
  if (!isExecutableOnlyCommand(launch.command))
    return account?.source === "api_key" ? { kind: "api" } : { kind: "unavailable" };
  if (source === "codex") {
    // Codex sends requests to `OPENAI_BASE_URL` when it is set, but its app-server does not report the variable, so the
    // variable must be checked before the reported login.
    // An instance's API key forces API-provider arguments.
    return account?.source === "api_key" || request.options.env.OPENAI_BASE_URL
      ? { kind: "api" } : { kind: "codex" };
  }
  if (!claude) return { kind: "unavailable" };
  const billing = claudeBilling(request, claude, account);
  return billing.kind === "direct" || billing.kind === "gateway"
    ? { kind: "claude", current: claude, billing }
    : billing;
}

type LegacyProof = { identity: string; gatewaySlot: boolean };
type CheckPlan =
  | { kind: "answer"; answer: SubscriptionCheck }
  | { kind: "inspect"; route: Inspection; pin: StopPin; legacy?: LegacyProof; recheckSelection?: string };

function planAccount(reading: Reading): CheckPlan {
  const { source, provider, launch, request, session, claude } = reading;
  const context = request.gatewayContext;
  const delivery = context?.for === "delivery" ? context : undefined;
  const current = selectedAccount(provider, source, launch, request.options.env, claude, request.ownUrl);
  const stop = delivery?.stopSelection;
  const checked = delivery?.checkedSelection;
  const accountSource = launch.account?.source;
  const ordinary = !isAddedSelection(current) && !isAddedSelection(session?.launch?.selection) &&
    stop === undefined && checked === undefined;
  const opening = openingSelection(session);
  const pin = stopEvidence(isAddedSelection(current), session, context, accountSource, current);
  const answer = (check: SubscriptionCheck): CheckPlan => ({ kind: "answer", answer: { ...check, ...pin } });
  const blocked = !!session?.uncertain || isUnavailableSelection(current) ||
    isUnavailableSelection(opening) || isUnavailableSelection(stop);

  // Compare readable evidence before interpreting a *different* account's route as this stop's billing.
  if (!ordinary && !blocked && [opening, stop, checked].some(value =>
    compareSelections(value, current) === "different"))
    return answer({ ...unknownCheck(), selectionChanged: true });

  const route = configuredRoute(reading);
  if (route.kind === "api") return answer(apiCheck());
  if (route.kind === "unavailable") return answer(unknownCheck());

  if (!ordinary) {
    if (blocked) return answer(unknownCheck());
    if (accountSource !== "cli_login") {
      if (delivery ? !delivery.identity : (!opening || (context?.for === "planning" && !context.observed)))
        return answer(unknownCheck());
    }
  }

  // A missing pin on an old bound row is not authority to use an endpoint-only gateway identity for an added account.
  const legacy = launch.account && delivery?.identity && stop === undefined
    ? { identity: delivery.identity,
        gatewaySlot: route.kind === "claude" && route.current.credential === "stored-token" }
    : undefined;
  // For ordinary direct readers leave the old read count alone. A recovered added login with no stop pin, or a
  // previously pinned selection, still needs a fresh identity read after the timeline. This fact is not a saved pin.
  const recheckSelection = !ordinary && delivery && request.mode === "usage" ? current : undefined;
  return { kind: "inspect", route, pin, legacy, recheckSelection };
}

type Inspect = (request: NativeRequest, route: Inspection) => Promise<SubscriptionCheck>;

export async function checkSelectedAccount(reading: Reading, inspect: Inspect): Promise<SubscriptionCheck> {
  const plan = planAccount(reading);
  if (plan.kind === "answer") return plan.answer;
  const { request } = reading;
  try {
    const read = (request: NativeRequest) => inspect(request, plan.route);
    const finish = (check: SubscriptionCheck): SubscriptionCheck => ({
      ...check, ...plan.pin,
      ...(check.auth === "subscription" && check.status === "ready" && plan.recheckSelection
        ? { recheckSelection: plan.recheckSelection } : {}),
    });
    if (plan.legacy) {
      const past = await read({ ...request, mode: "identity" });
      if (onGateway(past) && !plan.legacy.gatewaySlot) return finish(unknownCheck());
      if (!past.identity || past.identity !== plan.legacy.identity || request.mode === "identity")
        return finish(past);
    }
    return finish(await read(request));
  } catch (error) {
    throwIfConnectionClosed(error);
    return { ...unknownCheck(), ...plan.pin };
  }
}

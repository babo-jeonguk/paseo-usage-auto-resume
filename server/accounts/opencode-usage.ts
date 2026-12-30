import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isExhausted, unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { finiteNumber, record, timedRead } from "./usage-read";

const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const CONSOLE_CREDENTIAL =
  "SELECT id, value FROM credential WHERE integration_id = 'opencode' ORDER BY active DESC, time_created DESC, id DESC LIMIT 1";
const GO_CREDENTIAL =
  "SELECT id, value FROM credential WHERE integration_id = 'opencode-go' ORDER BY active DESC, time_created DESC, id DESC LIMIT 1";
const GO_WINDOWS = ["rolling", "weekly", "monthly"] as const;
const SESSION_HOST = "SELECT 1 FROM session_v2 WHERE id = ? LIMIT 1";
const SESSION_IDLE =
  "SELECT data FROM session_message WHERE session_id = ? AND type = 'idle' ORDER BY seq DESC LIMIT 1";
const BALANCE_TYPES = new Set([
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.quota",
]);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
/** An HTTP Bearer key is visible US-ASCII: no spaces, tabs, controls or non-ASCII bytes. */
const bearerKey = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/.test(value);

/** A reset time that OpenCode Go gives as a number is in milliseconds since the epoch, not in seconds. */
function goResetIso(value: unknown): string | null {
  const time =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function openCodeRoute(model: string | undefined): "go" | "zen" | "other" | null {
  if (!model) return null;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  const provider = model.slice(0, slash);
  if (provider === "opencode-go") return "go";
  if (provider === "opencode") return "zen";
  return "other";
}

function openCodeDataDir(env: NodeJS.ProcessEnv): string {
  return env.XDG_DATA_HOME
    ? join(env.XDG_DATA_HOME, "opencode")
    : join(env.HOME || homedir(), ".local", "share", "opencode");
}

function goUsage(body: unknown, identity: string): SubscriptionCheck {
  const usage = record(record(body).usage);
  const windows: QuotaWindow[] = [];
  for (const id of GO_WINDOWS) {
    const window = record(usage[id]),
      status = window.status,
      percent = finiteNumber(window.percent);
    const resetAt = goResetIso(window.resetsAt);
    if (
      (status !== "ok" && status !== "rate-limited") ||
      percent === undefined ||
      resetAt === null
    ) {
      return { auth: "subscription", status: "unknown", identity };
    }
    windows.push({
      id: `go:${id}`,
      usedPct: status === "rate-limited" ? 100 : Math.min(100, Math.max(0, percent)),
      resetAt,
    });
  }
  return {
    auth: "subscription",
    status: windows.some(isExhausted) ? "limited" : "ready",
    identity,
    windows,
  };
}

function freeUsage(idle: unknown, at: Date): SubscriptionCheck {
  const data = record(idle);
  if (
    data.outcome !== "failed" ||
    !data.error ||
    typeof data.error !== "object" ||
    Array.isArray(data.error)
  )
    return unknownCheck();
  const error = record(data.error);
  if (typeof error.type === "string" && BALANCE_TYPES.has(error.type))
    return { auth: "api", status: "unknown" };
  if (error.type !== "provider.free-limit") return unknownCheck();
  const created = finiteNumber(record(data.time).created),
    delay = finiteNumber(error.retryAfterMs);
  if (created === undefined || delay === undefined || delay <= 0)
    return { auth: "subscription", status: "ready" };
  const reset = created + delay;
  if (reset <= at.getTime()) return { auth: "subscription", status: "ready", windows: [] };
  return {
    auth: "subscription",
    status: "limited",
    windows: [{ id: "opencode:free", usedPct: 100, resetAt: new Date(reset).toISOString() }],
  };
}

async function readDatabase<T>(
  env: NodeJS.ProcessEnv,
  query: (db: DatabaseSync) => T,
): Promise<T | null> {
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(join(openCodeDataDir(env), "opencode.db"), { readOnly: true });
    return query(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* The rows are already read, so a failed close must not fail the read. */
    }
  }
}

type Idle = { data: unknown } | { reason: "session_not_in_database" };
type CredentialRow = { id: unknown; value: unknown };
type GoSelection = { console?: CredentialRow; go?: CredentialRow };
type GoCandidate = { key: string; identity: string };

const hostsSession = (db: DatabaseSync, sessionId: string): boolean =>
  db.prepare(SESSION_HOST).get(sessionId) !== undefined;

// A row with a NULL or non-string value must still count as present. If that row counted as missing, another
// credential, such as the one in `auth.json`, could be used in its place.
const rowOf = (value: unknown): CredentialRow | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const row = record(value);
  return { id: row.id, value: row.value };
};

async function selectCredentials(
  env: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<GoSelection | { reason: "session_not_in_database" } | null> {
  return await readDatabase<GoSelection | { reason: "session_not_in_database" }>(env, (db) => {
    if (!hostsSession(db, sessionId)) return { reason: "session_not_in_database" };
    return {
      console: rowOf(db.prepare(CONSOLE_CREDENTIAL).get()),
      go: rowOf(db.prepare(GO_CREDENTIAL).get()),
    };
  });
}

const consoleTarget = (value: Record<string, unknown>): "default" | "other" | "invalid" => {
  const metadata = value.metadata;
  if (metadata === undefined || metadata === null) return "default";
  if (typeof metadata !== "object" || Array.isArray(metadata)) return "invalid";
  const server = record(metadata).server;
  if (server === undefined) return "default";
  if (typeof server !== "string") return "invalid";
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "invalid";
  if (url.username || url.password || url.search || url.hash) return "invalid";
  const path = url.pathname.replace(/\/+$/, "");
  const isDefault =
    (url.origin === "https://opencode.ai" && path === "/console") ||
    (url.origin === "https://console.opencode.ai" && path === "");
  return isDefault ? "default" : "other";
};

const parseValue = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== "string") return {};
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
};

type UnusableCredential = { kind: "other_server" } | { kind: "oauth" } | { kind: "invalid" };
type CredentialClass = UnusableCredential | { kind: "candidate"; key: string };
type CredentialRowClass = UnusableCredential | { kind: "candidate"; key: string; id: string };

const classifyCredential = (value: Record<string, unknown>, keyType: string): CredentialClass => {
  const target = consoleTarget(value);
  if (target === "other") return { kind: "other_server" };
  if (target === "invalid") return { kind: "invalid" };
  if (value.type === "oauth") return { kind: "oauth" };
  return value.type === keyType && bearerKey(value.key)
    ? { kind: "candidate", key: value.key }
    : { kind: "invalid" };
};

const classifyRow = (row: CredentialRow, keyType: string): CredentialRowClass => {
  const classified = classifyCredential(parseValue(row.value), keyType);
  if (classified.kind !== "candidate") return classified;
  return nonEmpty(row.id)
    ? { kind: "candidate", key: classified.key, id: row.id }
    : { kind: "invalid" };
};

const keyHash = (key: string): string => createHash("sha256").update(key).digest("hex");
const dbIdentity = (id: string, key: string, model: string): string =>
  createHash("sha256")
    .update(JSON.stringify(["opencode", "go", id, keyHash(key), model]))
    .digest("hex");
const fileIdentity = (key: string, model: string): string =>
  createHash("sha256")
    .update(JSON.stringify(["opencode", "go", "file", "auth.json", keyHash(key), model]))
    .digest("hex");

type Unavailable =
  | "missing_model"
  | "database_unavailable"
  | "session_not_in_database"
  | "missing_credential"
  | "invalid_credential"
  | "oauth_credential"
  | "usage_unavailable"
  | "missing_session"
  | "no_free_limit_record";

interface OpenCodeLaunch {
  env: NodeJS.ProcessEnv;
}

interface OpenCodeAgent {
  id: string;
  model: string | undefined;
  sessionId: string | null | undefined;
}

export function createOpenCodeUsageReader(
  deps: {
    fetch?: typeof fetch;
    log?: (message: string) => void;
  } = {},
) {
  const fetchApi = deps.fetch ?? fetch;
  const log = deps.log ?? ((message: string) => console.warn(`[usage-auto-resume] ${message}`));

  async function goAnswer(
    key: string,
  ): Promise<{ ok: boolean; status: number; body?: unknown } | null> {
    try {
      return await timedRead(
        fetchApi,
        GO_USAGE_URL,
        { Authorization: `Bearer ${key}`, Accept: "application/json" },
        async (response) => {
          if (!response.ok) return { ok: false, status: response.status };
          try {
            return { ok: true, status: response.status, body: await response.json() };
          } catch {
            // A successful answer whose body is not JSON must stay `ok`: OpenCode accepted the credential, and only the
            // usage is unknown.
            return { ok: true, status: response.status };
          }
        },
      );
    } catch {
      return null;
    }
  }

  async function readAuthEntry(
    env: NodeJS.ProcessEnv,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const auth = record(
        JSON.parse(await readFile(join(openCodeDataDir(env), "auth.json"), "utf8")),
      );
      const entry = auth["opencode-go"];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
      return record(entry);
    } catch {
      return undefined;
    }
  }

  return async (
    launch: OpenCodeLaunch,
    agent: OpenCodeAgent,
    at: Date,
    mode: "identity" | "usage",
  ): Promise<SubscriptionCheck> => {
    const reason = (why: Unavailable) => log(`opencode usage unavailable for ${agent.id}: ${why}`);
    const unavailable = (why: Unavailable) => {
      reason(why);
      return unknownCheck();
    };
    const parseGoResult = (body: unknown, identity: string): SubscriptionCheck => {
      const check = goUsage(body, identity);
      if (check.status === "unknown") reason("usage_unavailable");
      return check;
    };
    const model = agent.model;
    const route = openCodeRoute(model);
    if (!route || !model) return unavailable("missing_model");
    if (route === "other") return { auth: "api", status: "unknown" };

    const sessionId = agent.sessionId;
    if (!sessionId) return unavailable("missing_session");

    if (route === "zen") {
      const idle = await readDatabase<Idle>(launch.env, (db) => {
        if (!hostsSession(db, sessionId)) return { reason: "session_not_in_database" };
        const row = db.prepare(SESSION_IDLE).get(sessionId);
        if (!row) return { data: null };
        try {
          return { data: JSON.parse(String(row.data)) as unknown };
        } catch {
          return { data: null };
        }
      });
      if (!idle) return unavailable("database_unavailable");
      if ("reason" in idle) return unavailable(idle.reason);
      const check = freeUsage(idle.data, at);
      if (check.auth === "unknown" && check.status === "unknown") reason("no_free_limit_record");
      return check;
    }

    const selection = await selectCredentials(launch.env, sessionId);
    if (!selection) return unavailable("database_unavailable");
    if ("reason" in selection) return unavailable(selection.reason);

    let consoleCandidate: GoCandidate | undefined;
    if (selection.console) {
      const classified = classifyRow(selection.console, "key");
      if (classified.kind === "oauth") return unavailable("oauth_credential");
      if (classified.kind === "invalid") return unavailable("invalid_credential");
      if (classified.kind === "candidate") {
        consoleCandidate = {
          key: classified.key,
          identity: dbIdentity(classified.id, classified.key, model),
        };
      }
    }

    let goCandidate: GoCandidate | undefined;
    if (selection.go) {
      const classified = classifyRow(selection.go, "key");
      if (classified.kind === "candidate") {
        goCandidate = {
          key: classified.key,
          identity: dbIdentity(classified.id, classified.key, model),
        };
      }
    } else {
      const entry = await readAuthEntry(launch.env);
      if (entry) {
        const classified = classifyCredential(entry, "api");
        if (classified.kind === "candidate") {
          goCandidate = { key: classified.key, identity: fileIdentity(classified.key, model) };
        }
      }
    }

    if (mode === "identity") {
      if (consoleCandidate && goCandidate) return { auth: "subscription", status: "unknown" };
      const single = consoleCandidate ?? goCandidate;
      if (!single) return unavailable(selection.go ? "invalid_credential" : "missing_credential");
      return { auth: "subscription", status: "unknown", identity: single.identity };
    }
    if (consoleCandidate) {
      const answer = await goAnswer(consoleCandidate.key);
      if (answer?.ok) return parseGoResult(answer.body, consoleCandidate.identity);
      if (goCandidate && answer && (answer.status === 401 || answer.status === 403)) {
        const retry = await goAnswer(goCandidate.key);
        if (retry?.ok) return parseGoResult(retry.body, goCandidate.identity);
      }
      reason("usage_unavailable");
      return { auth: "subscription", status: "unknown" };
    }
    if (goCandidate) {
      const answer = await goAnswer(goCandidate.key);
      return parseGoResult(answer?.ok ? answer.body : null, goCandidate.identity);
    }
    return unavailable(selection.go ? "invalid_credential" : "missing_credential");
  };
}

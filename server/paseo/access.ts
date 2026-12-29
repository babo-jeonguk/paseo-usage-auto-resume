import { ACCESS_DENIED, accessDenied } from "../../shared/access";
import type { AgentRead, Paseo } from "./paseo";
import type { createPaseoBinder, RawPaseo } from "./paseo-adapter";

export const READ_PERMISSION = "workspace.read";
export const WRITE_PERMISSION = "workspace.write";
const MANAGE_PERMISSION = "daemon.manage";
export const ACCESS_CONFIRMED_MS = 1_000;

/** Paseo passes on only the message of an error that a request handler throws. */
export class AccountDenied extends Error {
  override readonly name = "AccountDenied";
  constructor() { super(ACCESS_DENIED); }
}

export interface Account {
  readonly write: boolean;
  /** Rejects with `AccountDenied` when refused. The answer says whether the confirmation still counts. */
  confirm(agentId: string, need: "read" | "write"): Promise<() => boolean>;
  /** `project` of each conversation the account may read, all of them read at one moment. */
  readable<T>(agentIds: readonly string[], project: (read: AgentRead) => Promise<T>): Promise<Map<string, T>>;
}

/** Without `account` the host does not tell accounts apart. */
export interface CallerPaseo extends Paseo {
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 make `account` required.
  readonly account?: Account;
}

export interface CallerContext {
  readonly paseo: RawPaseo;
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 make `account` required.
  readonly account?: { readonly permissions?: readonly string[] };
}

// COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require server.paseo and remove this check.
export function ownConnection(server: object): RawPaseo | undefined {
  return (server as { readonly paseo?: RawPaseo }).paseo;
}

export function admitting<Contract extends object>(
  server: object, contract: Contract, permission: typeof READ_PERMISSION | typeof WRITE_PERMISSION,
): Contract {
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 always return the copy with the permission.
  return ownConnection(server) ? { ...contract, permissions: [permission] } : contract;
}

export function callerPaseo(
  bind: ReturnType<typeof createPaseoBinder>,
  context: CallerContext,
  service: Paseo | undefined,
  elapsed: () => number = () => performance.now(),
): CallerPaseo {
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 remove the `!service` branch and require the service.
  if (!service) return bind(context.paseo);
  const connection = bind(context.paseo, () => new AccountDenied());
  const permissions = context.account?.permissions ?? [];
  const manages = permissions.includes(MANAGE_PERMISSION);

  const currentAllows = async (permission: string): Promise<void> => {
    // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 remove the missing-`access` branch.
    const access = context.paseo.access;
    if (!access) throw new AccountDenied();
    let status;
    try {
      status = await access.status();
    } catch (error) {
      if (accessDenied(error)) throw new AccountDenied();
      throw error;
    }
    if (!status.currentAccount.permissions.includes(permission)) throw new AccountDenied();
  };

  const inReach = async (agentId: string, read: AgentRead): Promise<void> => {
    if (read.kind === "found") {
      if (read.agent.id !== agentId) throw new AccountDenied();
      return;
    }
    if (!manages) {
      if (read.kind === "unreadable") throw read.cause;
      throw new AccountDenied();
    }
    await currentAllows(MANAGE_PERMISSION);
  };

  const confirm = async (agentId: string, need: "read" | "write"): Promise<() => boolean> => {
    if (need === "write" && !permissions.includes(WRITE_PERMISSION)) throw new AccountDenied();
    let read: AgentRead;
    if (need === "write") {
      [read] = await Promise.all([connection.agent(agentId), currentAllows(WRITE_PERMISSION)]);
    } else {
      read = await connection.agent(agentId);
    }
    await inReach(agentId, read);
    const at = elapsed();
    return () => elapsed() - at <= ACCESS_CONFIRMED_MS;
  };

  const readable = async <T>(agentIds: readonly string[], project: (read: AgentRead) => Promise<T>): Promise<Map<string, T>> => {
    const kept = new Map<string, { value: T; at: number }>();
    const readOne = async (id: string): Promise<{ read: AgentRead; at: number } | null> => {
      try {
        const read = await connection.agent(id);
        await inReach(id, read);
        return { read, at: elapsed() };
      } catch (error) {
        if (error instanceof AccountDenied) return null;
        throw error;
      }
    };
    await Promise.all([...new Set(agentIds)].map(async (id) => {
      const judged = await readOne(id);
      if (!judged) return;
      try {
        kept.set(id, { value: await project(judged.read), at: judged.at });
      } catch (error) {
        if (!(error instanceof AccountDenied)) throw error;
      }
    }));
    for (;;) {
      const now = elapsed();
      const stale = [...kept].filter(([, entry]) => now - entry.at > ACCESS_CONFIRMED_MS);
      if (stale.length === 0) break;
      await Promise.all(stale.map(async ([id, entry]) => {
        const judged = await readOne(id);
        if (judged) entry.at = judged.at;
        else kept.delete(id);
      }));
    }
    return new Map([...kept].map(([id, { value }]) => [id, value]));
  };

  return {
    ...connection,
    configuration: () => service.configuration(),
    account: {
      write: permissions.includes(WRITE_PERMISSION),
      confirm,
      readable,
    },
  };
}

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
  readonly account?: Account;
}

export interface CallerContext {
  readonly paseo: RawPaseo;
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
  if (!service) return bind(context.paseo);
  const connection = bind(context.paseo, () => new AccountDenied());
  const permissions = context.account?.permissions ?? [];
  const manages = permissions.includes(MANAGE_PERMISSION);

  const inReach = (agentId: string, read: AgentRead): void => {
    if (read.kind === "found") {
      if (read.agent.id !== agentId) throw new AccountDenied();
      return;
    }
    if (!manages) {
      if (read.kind === "unreadable") throw read.cause;
      throw new AccountDenied();
    }
  };

  const currentWrite = async (): Promise<void> => {
    const access = context.paseo.access;
    if (!access) throw new AccountDenied();
    let status;
    try {
      status = await access.status();
    } catch (error) {
      if (accessDenied(error)) throw new AccountDenied();
      throw error;
    }
    if (!status.currentAccount.permissions.includes(WRITE_PERMISSION)) throw new AccountDenied();
  };

  const confirm = async (agentId: string, need: "read" | "write"): Promise<() => boolean> => {
    if (need === "write" && !permissions.includes(WRITE_PERMISSION)) throw new AccountDenied();
    let read: AgentRead;
    if (need === "write") {
      [read] = await Promise.all([connection.agent(agentId), currentWrite()]);
    } else {
      read = await connection.agent(agentId);
    }
    inReach(agentId, read);
    const at = elapsed();
    return () => elapsed() - at <= ACCESS_CONFIRMED_MS;
  };

  const readable = async <T>(agentIds: readonly string[], project: (read: AgentRead) => Promise<T>): Promise<Map<string, T>> => {
    const ids = [...new Set(agentIds)];
    const kept = new Map<string, { value: T; at: number }>();
    let pending = ids;
    while (pending.length > 0) {
      const results = await Promise.all(pending.map(async (id) => {
        try {
          const read = await connection.agent(id);
          inReach(id, read);
          const value = await project(read);
          return { id, kept: true as const, value, at: elapsed() };
        } catch (error) {
          if (error instanceof AccountDenied) return { id, kept: false as const };
          throw error;
        }
      }));
      for (const result of results) {
        if (result.kept) kept.set(result.id, { value: result.value, at: result.at });
        else kept.delete(result.id);
      }
      const now = elapsed();
      pending = ids.filter((id) => {
        const entry = kept.get(id);
        return entry !== undefined && now - entry.at > ACCESS_CONFIRMED_MS;
      });
    }
    const result = new Map<string, T>();
    for (const id of ids) {
      const entry = kept.get(id);
      if (entry) result.set(id, entry.value);
    }
    return result;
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

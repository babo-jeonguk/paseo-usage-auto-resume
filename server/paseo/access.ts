import { ACCESS_DENIED, accessDenied } from "../../shared/access";
import type { AgentRead, Paseo } from "./paseo";
import type { createPaseoBinder, RawPaseo } from "./paseo-adapter";

export const READ_PERMISSION = "workspace.read";
export const WRITE_PERMISSION = "workspace.write";
const MANAGE_PERMISSION = "daemon.manage";
const ACCESS_CONFIRMED_MS = 1_000;

/** Paseo passes on only the message of an error that a request handler throws. */
export class AccountDenied extends Error {
  override readonly name = "AccountDenied";
  constructor() {
    super(ACCESS_DENIED);
  }
}

export interface Account {
  readonly write: boolean;
  /** Rejects with `AccountDenied` when refused. */
  confirmRead(agentId: string): Promise<void>;
  /**
   * Offer `accept` the decision where the row is read or written: it runs only while the confirmation still counts.
   * Otherwise access is confirmed again and `attempt` starts over, so nothing outside the decision may take effect in
   * it. Rejects with `AccountDenied` when refused.
   */
  withWrite<T>(
    agentId: string,
    attempt: (accept: (decide: () => T) => void) => Promise<void>,
  ): Promise<T>;
  /** `project` of each conversation the account may read, all of them read at one moment. */
  readable<T>(
    agentIds: readonly string[],
    project: (read: AgentRead) => Promise<T>,
  ): Promise<Map<string, T>>;
}

/** Without `account` the host does not tell accounts apart. */
export interface CallerPaseo extends Paseo {
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 make both `account` and `providerVerification` required.
  readonly account?: Account;
  /** Internal evidence for subscription checks, never a source for caller-visible discovery. */
  readonly providerVerification?: Pick<Paseo, "configuration" | "providers">;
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
  server: object,
  contract: Contract,
  permission: typeof READ_PERMISSION | typeof WRITE_PERMISSION,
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
  const write = permissions.includes(WRITE_PERMISSION);
  const manages = permissions.includes(MANAGE_PERMISSION);

  const currentPermissions = async (): Promise<readonly string[]> => {
    // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 remove the missing-`access` branch.
    const access = context.paseo.access;
    if (!access) throw new AccountDenied();
    try {
      const status = await access.status();
      return status.currentAccount.permissions;
    } catch (error) {
      if (accessDenied(error)) throw new AccountDenied();
      throw error;
    }
  };

  const reach = async (
    agentId: string,
    need: "read" | "write",
  ): Promise<{ read: AgentRead; at: number }> => {
    if (need === "write" && !write) throw new AccountDenied();
    const agentRead = connection.agent(agentId);
    const permissionsRead = need === "write" || manages ? currentPermissions() : null;
    // An answer that does not decide this read may still fail, so it must not go unhandled.
    void permissionsRead?.catch(() => undefined);
    const read = await agentRead;
    if (read.kind === "found" && read.agent.id !== agentId) throw new AccountDenied();
    const current = read.kind === "found" && need === "read" ? [] : await (permissionsRead ?? []);
    if (need === "write" && !current.includes(WRITE_PERMISSION)) throw new AccountDenied();
    if (read.kind === "found" || (manages && current.includes(MANAGE_PERMISSION))) {
      return { read, at: elapsed() };
    }
    if (read.kind === "unreadable") throw read.cause;
    throw new AccountDenied();
  };

  const confirmRead = async (agentId: string): Promise<void> => {
    await reach(agentId, "read");
  };

  const withWrite = async <T>(
    agentId: string,
    attempt: (accept: (decide: () => T) => void) => Promise<void>,
  ): Promise<T> => {
    for (;;) {
      const { at } = await reach(agentId, "write");
      const pass: { accepted?: { value: T } } = {};
      await attempt((decide) => {
        if (elapsed() - at <= ACCESS_CONFIRMED_MS) pass.accepted = { value: decide() };
      });
      if (pass.accepted) return pass.accepted.value;
    }
  };

  const readable = async <T>(
    agentIds: readonly string[],
    project: (read: AgentRead) => Promise<T>,
  ): Promise<Map<string, T>> => {
    const kept = new Map<string, { value: T; at: number }>();
    const readOne = async (id: string): Promise<{ read: AgentRead; at: number } | null> => {
      try {
        return await reach(id, "read");
      } catch (error) {
        if (error instanceof AccountDenied) return null;
        throw error;
      }
    };
    await Promise.all(
      [...new Set(agentIds)].map(async (id) => {
        const judged = await readOne(id);
        if (!judged) return;
        try {
          kept.set(id, { value: await project(judged.read), at: judged.at });
        } catch (error) {
          if (!(error instanceof AccountDenied)) throw error;
        }
      }),
    );
    for (;;) {
      const now = elapsed();
      const stale = [...kept].filter(([, entry]) => now - entry.at > ACCESS_CONFIRMED_MS);
      if (stale.length === 0) break;
      await Promise.all(
        stale.map(async ([id, entry]) => {
          const judged = await readOne(id);
          if (judged) entry.at = judged.at;
          else kept.delete(id);
        }),
      );
    }
    return new Map([...kept].map(([id, { value }]) => [id, value]));
  };

  const providerVerification = {
    configuration: () => service.configuration(),
    providers: () => service.providers(),
  };
  return {
    ...connection,
    configuration: providerVerification.configuration,
    providerVerification,
    account: {
      write,
      confirmRead,
      withWrite,
      readable,
    },
  };
}

import { ACCESS_DENIED } from "../../shared/access";
import type { AgentRead, Paseo } from "./paseo";
import type { createPaseoBinder, RawPaseo } from "./paseo-adapter";

export const READ_PERMISSION = "workspace.read";
export const WRITE_PERMISSION = "workspace.write";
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

export function ownConnection(_server: object): RawPaseo | undefined {
  throw new Error("not implemented");
}

export function admitting<Contract extends object>(
  _server: object, _contract: Contract, _permission: typeof READ_PERMISSION | typeof WRITE_PERMISSION,
): Contract {
  throw new Error("not implemented");
}

export function callerPaseo(
  _bind: ReturnType<typeof createPaseoBinder>,
  _context: CallerContext,
  _service: Paseo | undefined,
  _elapsed: () => number = () => performance.now(),
): CallerPaseo {
  throw new Error("not implemented");
}

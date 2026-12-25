import { z } from "zod";
import { createRowFile } from "./row-file";
import type { AtWrite, RouteConflicts } from "../session/session-freshness";

const ConflictSchema = z.object({ agentId: z.string(), provider: z.string() });

/**
 * Agents whose session had a route conflict, kept beside the jobs so a restart before any stop
 * still knows. Only the agent and its provider are saved, never a route. A file that cannot be
 * read fails every call: it may name any agent.
 */
export function createConflictStore(path: string): RouteConflicts {
  const file = createRowFile({
    path, noun: "route conflict", field: "conflicts", strict: true,
    decode: (raw) => ConflictSchema.safeParse(raw).data ?? null,
  });
  return {
    list: () => file.list(),
    mark: (agentId: string, provider: string, current: AtWrite) => file.edit((rows) => {
      if (!current() || rows.some((row) => row.agentId === agentId && row.provider === provider)) return { result: undefined };
      return { rows: [...rows.filter((row) => row.agentId !== agentId), { agentId, provider }], result: undefined };
    }),
    clear: (agentId: string) => file.edit((rows) => {
      const rest = rows.filter((row) => row.agentId !== agentId);
      return { rows: rest.length < rows.length ? rest : undefined, result: undefined };
    }),
  };
}

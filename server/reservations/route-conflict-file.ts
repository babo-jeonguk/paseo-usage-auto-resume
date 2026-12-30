import { z } from "zod";
import { createRowFile } from "./row-file";
import type { AtWrite, RouteConflicts } from "../session/session-freshness";

const ConflictSchema = z.object({ agentId: z.string(), provider: z.string() });

/**
 * Conflicts are saved so that a restart does not forget them. A file that cannot be read must fail every call, because
 * any agent may be in it: reading the file as empty would clear a session whose route is in doubt.
 */
export function createConflictStore(path: string): RouteConflicts {
  const file = createRowFile({
    path,
    noun: "route conflict",
    field: "conflicts",
    strict: true,
    decode: (raw) => ConflictSchema.safeParse(raw).data ?? null,
  });
  return {
    list: () => file.list(),
    mark: (agentId: string, provider: string, current: AtWrite) =>
      file.edit((rows) => {
        if (!current() || rows.some((row) => row.agentId === agentId && row.provider === provider))
          return { result: undefined };
        return {
          rows: [...rows.filter((row) => row.agentId !== agentId), { agentId, provider }],
          result: undefined,
        };
      }),
    clear: (agentId: string) =>
      file.edit((rows) => {
        const rest = rows.filter((row) => row.agentId !== agentId);
        return { rows: rest.length < rows.length ? rest : undefined, result: undefined };
      }),
  };
}

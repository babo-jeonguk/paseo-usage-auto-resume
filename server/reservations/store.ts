import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { paseoHome } from "../paseo/paseo-home";
import {
  decodeRow,
  reservationOf,
  type ResumeJob,
  type SettledStop,
  type StoredJob,
  type StoredRow,
} from "./reservation-row";
import { createConflictStore } from "./route-conflict-file";
import { createRowFile } from "./row-file";

function defaultStorePath(): string {
  return join(paseoHome(process.env), "plugin-data", "usage-auto-resume", "jobs.json");
}

/** Only `row` shows settled stops. To every other reader their agents have no reservation. */
export function createJobStore(path = defaultStorePath(), onChange?: (agentId: string) => void) {
  const file = createRowFile<StoredRow>({
    path,
    noun: "job",
    field: "jobs",
    decode: decodeRow,
  });

  return {
    conflicts: createConflictStore(join(dirname(path), "route-conflicts.json")),
    list: async () => (await file.list()).flatMap((row) => reservationOf(row) ?? []),
    row: async (agentId: string) =>
      (await file.list()).find((row) => row.agentId === agentId) ?? null,
    update: (
      agentId: string,
      change: (row: StoredRow | null) => StoredJob | SettledStop | null | undefined,
    ) =>
      file.edit<ResumeJob | null>(
        (rows) => {
          const row = rows.find((entry) => entry.agentId === agentId) ?? null;
          const changed = change(row);
          if (changed === undefined || (changed === null && row === null))
            return { result: reservationOf(row) };
          const rest = rows.filter((entry) => entry.agentId !== agentId);
          if (changed === null) return { rows: rest, result: null };
          const next: StoredRow =
            changed.state === "settled" ? changed : { ...changed, id: changed.id ?? randomUUID() };
          return { rows: [...rest, next], result: reservationOf(next) };
        },
        () => onChange?.(agentId),
      ),
  };
}

type StoreFiles = ReturnType<typeof createJobStore>;
export type JobStore = Omit<StoreFiles, "conflicts"> & Partial<Pick<StoreFiles, "conflicts">>;

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { decodeRow, reservationOf, type ResumeJob, type SettledStop, type StoredJob, type StoredRow } from "./reservation-row";
import { createConflictStore } from "./route-conflict-file";
import { createRowFile } from "./row-file";

export function defaultStorePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "usage-auto-resume", "jobs.json");
}

const isJob = (row: StoredRow): row is ResumeJob => row.state !== "settled";

/** Only `row` shows settled stops. To every other reader their agents have no reservation. */
export function createJobStore(path = defaultStorePath(), onChange?: () => void) {
  const file = createRowFile<StoredRow>({
    path,
    noun: "job",
    field: "jobs",
    decode: decodeRow,
    onChange,
  });

  return {
    conflicts: createConflictStore(join(dirname(path), "route-conflicts.json")),
    list: async () => (await file.list()).filter(isJob),
    row: async (agentId: string) => (await file.list()).find((row) => row.agentId === agentId) ?? null,
    update: (
      agentId: string,
      change: (row: StoredRow | null) => StoredJob | SettledStop | null | undefined,
    ) =>
      file.edit<ResumeJob | null>((rows) => {
        const row = rows.find((entry) => entry.agentId === agentId) ?? null;
        const changed = change(row);
        if (changed === undefined || (changed === null && row === null)) return { result: reservationOf(row) };
        const rest = rows.filter((entry) => entry.agentId !== agentId);
        if (changed === null) return { rows: rest, result: null };
        if (changed.state === "settled") return { rows: [...rest, changed], result: null };
        const next = { ...changed, id: changed.id ?? randomUUID() };
        return { rows: [...rest, next], result: next };
      }),
  };
}

type StoreFiles = ReturnType<typeof createJobStore>;
export type JobStore = Omit<StoreFiles, "conflicts"> & Partial<Pick<StoreFiles, "conflicts">>;

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { HistoryEntrySchema, type HistoryEntry } from "../../shared/rpc";
import { createRowFile } from "./row-file";

export const HISTORY_WINDOW_MS = 24 * 3_600_000;
export const HISTORY_MAX_ENTRIES = 200;

export type HistoryRecord = Omit<HistoryEntry, "id" | "at">;

export function defaultHistoryPath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "usage-auto-resume", "history.json");
}

/** The history must stay out of `jobs.json`, so that a failed write of the history never affects a reservation. */
export function createHistoryStore(options: { path?: string; now?: () => Date; onChange?: (agentId: string) => void } = {}): {
  list(): Promise<HistoryEntry[]>;
  append(record: HistoryRecord): Promise<void>;
} {
  const path = options.path ?? defaultHistoryPath();
  const now = options.now ?? (() => new Date());
  const file = createRowFile<HistoryEntry>({
    path,
    noun: "history",
    field: "entries",
    decode: (raw) => {
      const checked = HistoryEntrySchema.safeParse(raw);
      return checked.success ? checked.data : null;
    },
    onChange: () => options.onChange?.("not implemented"),
  });

  const recent = (entries: HistoryEntry[]) => {
    const since = now().getTime() - HISTORY_WINDOW_MS;
    return entries.filter((entry) => Date.parse(entry.at) >= since).slice(-HISTORY_MAX_ENTRIES);
  };

  return {
    list: async () => recent(await file.list()).reverse(),
    append: (record: HistoryRecord) => {
      const entry: HistoryEntry = { id: randomUUID(), at: now().toISOString(), ...record };
      return file.edit((rows) => ({ rows: recent([...rows, entry]), result: undefined }));
    },
  };
}

export type HistoryStore = ReturnType<typeof createHistoryStore>;

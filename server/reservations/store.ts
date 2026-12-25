import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { decodeResumeJob, type ResumeJob, type StoredJob } from "./reservation-row";
import { createConflictStore } from "./route-conflict-file";
import { createRowFile } from "./row-file";

export function defaultStorePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "usage-auto-resume", "jobs.json");
}

/** One job per agent, persisted so a daemon or plugin restart keeps the schedule. */
export function createJobStore(path = defaultStorePath(), onChange?: () => void) {
  const file = createRowFile<ResumeJob>({
    path,
    noun: "job",
    field: "jobs",
    decode: decodeResumeJob,
    onChange,
  });

  return {
    conflicts: createConflictStore(join(dirname(path), "route-conflicts.json")),
    list: () => file.list(),
    /**
     * Applies `change` to the agent's job: a job replaces it, null removes it, undefined keeps it.
     * A job without an id is a new reservation and gets one.
     */
    update: (agentId: string, change: (current: ResumeJob | null) => StoredJob | null | undefined) =>
      file.edit((jobs) => {
        const index = jobs.findIndex((job) => job.agentId === agentId);
        const current = index === -1 ? null : jobs[index]!;
        const changed = change(current);
        if (changed === undefined || (changed === null && current === null)) return { result: current };
        const next = changed && { ...changed, id: changed.id ?? randomUUID() };
        const rest = jobs.filter((job) => job.agentId !== agentId);
        return next ? { rows: [...rest, next], result: next } : { rows: rest, result: null };
      }),
  };
}

type StoreFiles = ReturnType<typeof createJobStore>;
/** Without `conflicts`, a restart forgets a route conflict no reservation saved. */
export type JobStore = Omit<StoreFiles, "conflicts"> & Partial<Pick<StoreFiles, "conflicts">>;

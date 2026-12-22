import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** A JSON file of rows, `{ version: 1, [field]: rows }`, changed by one owner at a time. */
export function createRowFile<T>(options: {
  path: string;
  /** Names the file in log lines. */
  noun: "job" | "history";
  field: "jobs" | "entries";
  /** The row, or null when this version cannot read it; the other rows are kept. */
  decode: (raw: unknown) => T | null;
  onChange?: () => void;
}): {
  list(): Promise<T[]>;
  /** Decides on the rows as stored now, in one turn of the queue. Without `rows` nothing is written or announced. */
  edit<R>(change: (rows: T[]) => { rows?: readonly T[]; result: R }): Promise<R>;
} {
  const { path, noun, field, decode, onChange } = options;
  // Hooks and the tick share one process; a promise chain serializes read-modify-write.
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <R>(work: () => Promise<R>): Promise<R> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
  // Each problem is reported once, not on every 30-second read until the next write.
  const reported = new Set<string>();
  const report = (problem: string, detail?: string) => {
    if (reported.has(problem)) return;
    reported.add(problem);
    console.error(`[usage-auto-resume] ${problem}`, ...(detail ? [detail] : []));
  };

  const rowsIn = (raw: unknown): unknown[] | null => {
    const file = raw as Record<string, unknown> | null;
    const rows = file?.version === 1 ? file[field] : null;
    return Array.isArray(rows) ? rows : null;
  };

  async function read(): Promise<T[]> {
    try {
      const storedRows = rowsIn(JSON.parse(await readFile(path, "utf8")));
      if (storedRows === null) {
        report(`${noun} file failed validation; starting empty`);
        return [];
      }
      // Rows are checked one by one, so a row this version cannot read costs only itself.
      const rows = storedRows.flatMap((raw) => {
        const row = decode(raw);
        return row === null ? [] : [row];
      });
      if (rows.length < storedRows.length) report(`skipped ${noun} rows this version does not recognize`);
      return rows;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        report(`could not read ${noun} file; starting empty`, String(error));
      }
    }
    return [];
  }

  async function write(rows: readonly T[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify({ version: 1, [field]: rows }, null, 2), "utf8");
    await rename(temp, path);
  }

  return {
    list: () => serialize(read),
    edit: <R>(change: (rows: T[]) => { rows?: readonly T[]; result: R }) =>
      serialize(async () => {
        const rows = await read();
        const changed = change(rows);
        if (changed.rows !== undefined) {
          await write(changed.rows);
          // Only a completed write is announced; a change without rows is not.
          onChange?.();
        }
        return changed.result;
      }),
  };
}

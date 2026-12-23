import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const READ_RETRY_MS = [50, 200, 1000];

/** A JSON file of rows, `{ version: 1, [field]: rows }`, changed by one owner at a time. */
export function createRowFile<T>(options: {
  path: string;
  /** Names the file in log lines. */
  noun: "job" | "history" | "route conflict";
  field: "jobs" | "entries" | "conflicts";
  /** The row, or null when this version cannot read it; the other rows are kept. */
  decode: (raw: unknown) => T | null;
  /**
   * Fail instead of reading damaged content, or a row this version cannot read, as empty. A change
   * fails too, so what is there is never written over. Only a missing file is empty.
   */
  strict?: boolean;
  onChange?: () => void;
}): {
  list(): Promise<T[]>;
  /** Decides on the rows as stored now, in one turn of the queue. Without `rows` nothing is written or announced. */
  edit<R>(change: (rows: T[]) => { rows?: readonly T[]; result: R }): Promise<R>;
} {
  const { path, noun, field, decode, strict, onChange } = options;
  // Hooks and the tick share one process; a promise chain serializes read-modify-write.
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <R>(work: () => Promise<R>): Promise<R> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
  // Each problem is reported once, not on every 30-second read.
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

  // A refused read is not an empty file; the waits stay in the queue so nothing is decided before the last try.
  async function readText(): Promise<string | null> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        const wait = READ_RETRY_MS[attempt];
        if (wait === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  async function read(): Promise<T[]> {
    const text = await readText();
    if (text === null) return [];
    // The content is left out of the error, which is logged.
    const damaged = () => new Error(`The ${noun} file ${path} is damaged`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      if (strict) throw damaged();
      report(`could not read ${noun} file; starting empty`, String(error));
      return [];
    }
    const storedRows = rowsIn(raw);
    if (storedRows === null) {
      if (strict) throw damaged();
      report(`${noun} file failed validation; starting empty`);
      return [];
    }
    // Rows are checked one by one, so a row this version cannot read costs only itself.
    const rows = storedRows.flatMap((row) => {
      const decoded = decode(row);
      return decoded === null ? [] : [decoded];
    });
    if (strict && rows.length < storedRows.length) throw damaged();
    if (rows.length < storedRows.length) report(`skipped ${noun} rows this version does not recognize`);
    return rows;
  }

  async function write(rows: readonly T[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: 1, [field]: rows }, null, 2), "utf8");
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch((removeError) => {
        report(`could not remove a temporary ${noun} file`, String(removeError));
      });
      throw error;
    }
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

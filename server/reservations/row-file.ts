import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const READ_RETRY_MS = [50, 200, 1000];

export function createRowFile<T>(options: {
  path: string;
  noun: "job" | "history" | "route conflict";
  field: "jobs" | "entries" | "conflicts";
  decode: (raw: unknown) => T | null;
  /**
   * With `strict`, damaged content or a row this version cannot read must fail every read and change: taken as empty,
   * the file would be written over at the next change.
   */
  strict?: boolean;
}): {
  list(): Promise<T[]>;
  edit<R>(
    change: (rows: T[]) => { rows?: readonly T[]; result: R },
    stored?: () => void,
  ): Promise<R>;
} {
  const { path, noun, field, decode, strict } = options;
  // Hooks and the tick change the same file in one process, so every read and change must go through this queue: of two
  // changes that overlap, one could be lost.
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <R>(work: () => Promise<R>): Promise<R> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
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

  // Only ENOENT may count as an empty file: a read refused for a moment would otherwise look like a file without rows,
  // and the next change would write over them. The waits stay inside the queue, so that no change runs between the
  // tries.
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
    // The parse error must not be added to this error, which callers log, nor to the report below: it can quote the
    // file's content, for example a part of a note.
    const damaged = () => new Error(`The ${noun} file ${path} is damaged`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      if (strict) throw damaged();
      report(`could not read ${noun} file; starting empty`);
      return [];
    }
    const storedRows = rowsIn(raw);
    if (storedRows === null) {
      if (strict) throw damaged();
      report(`${noun} file failed validation; starting empty`);
      return [];
    }
    const rows = storedRows.flatMap((row) => {
      const decoded = decode(row);
      return decoded === null ? [] : [decoded];
    });
    if (strict && rows.length < storedRows.length) throw damaged();
    if (rows.length < storedRows.length)
      report(`skipped ${noun} rows this version does not recognize`);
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
    edit: <R>(change: (rows: T[]) => { rows?: readonly T[]; result: R }, stored?: () => void) =>
      serialize(async () => {
        const rows = await read();
        const changed = change(rows);
        if (changed.rows !== undefined) {
          await write(changed.rows);
          stored?.();
        }
        return changed.result;
      }),
  };
}

import { readdirSync, readFileSync } from 'node:fs';

// Kills the processes that were started with the given variables, and returns the ids of those that may still run. A
// process number alone does not tell whose it is, because the system reuses the number of an ended process, so each is
// judged by its own environment right before the signal. Only Linux lets another process read that; elsewhere this ends
// nothing.
export function endOwnedProcesses(mark, kill = process.kill) {
  const wanted = Object.entries(mark).map(([name, value]) => `${name}=${value}`);
  if (process.platform !== 'linux' || !wanted.length) return [];
  const owned = (pid) => {
    try {
      const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return wanted.every((entry) => environment.includes(entry));
    } catch { return false; }
  };
  return readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => {
    if (!owned(pid)) return false;
    try { kill(pid, 'SIGKILL'); return true; } catch (error) { return error.code !== 'ESRCH'; }
  });
}

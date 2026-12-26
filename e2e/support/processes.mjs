import { readdirSync, readFileSync } from 'node:fs';

// Kills the processes that were started with the given variables, and returns their ids. A process number alone does not
// tell whose it is, because the system reuses the number of an ended process, so each is judged by its own environment
// right before the signal. Only Linux lets another process read that; elsewhere this ends nothing.
export function endOwnedProcesses(mark) {
  const wanted = Object.entries(mark).map(([name, value]) => `${name}=${value}`);
  if (process.platform !== 'linux' || !wanted.length) return [];
  return readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => {
    try {
      const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return wanted.every((entry) => environment.includes(entry)) && process.kill(pid, 'SIGKILL');
    } catch { return false; }
  });
}

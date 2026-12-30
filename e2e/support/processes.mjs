import { readdirSync, readFileSync } from "node:fs";

// Kills the run's processes and returns those that may still run. The system reuses process numbers, so each is judged by
// the variables it was started with right before the signal. Only Linux shows them; elsewhere this ends nothing.
export function endOwnedProcesses(mark, kill = process.kill) {
  const wanted = Object.entries(mark).map(([name, value]) => `${name}=${value}`);
  if (process.platform !== "linux" || !wanted.length) return [];
  const owned = (pid) => {
    try {
      const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      return wanted.every((entry) => environment.includes(entry));
    } catch {
      return false;
    }
  };
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => {
      if (!owned(pid)) return false;
      try {
        kill(pid, "SIGKILL");
        return true;
      } catch (error) {
        return error.code !== "ESRCH";
      }
    });
}

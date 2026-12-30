/**
 * A `catch` with a fallback must rethrow a closed connection: a send may already have gone, and a failed read must not
 * count as a missing agent. Paseo's client throws `DaemonConnectionError` for a lost transport and a plain error once
 * its own runtime is closed.
 */
export function isConnectionClosed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "DaemonConnectionError" ||
    error.message === "Daemon client closed" ||
    error.message.startsWith("Transport not connected")
  );
}

export function throwIfConnectionClosed(error: unknown): void {
  if (isConnectionClosed(error)) throw error;
}

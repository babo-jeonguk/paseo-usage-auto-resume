/**
 * Whether the daemon closed the plugin's connection. That says nothing about what was read or sent, so a catch with a
 * fallback has to rethrow it to the edge of the operation.
 * The client throws `DaemonConnectionError` for a lost transport and a plain error once its own runtime is closed.
 */
export function isConnectionClosed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "DaemonConnectionError"
    || error.message === "Daemon client closed"
    || error.message.startsWith("Transport not connected");
}

export function throwIfConnectionClosed(error: unknown): void {
  if (isConnectionClosed(error)) throw error;
}

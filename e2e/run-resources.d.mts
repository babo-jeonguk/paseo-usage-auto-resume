import type { ChildProcess } from "node:child_process";

/** The real daemon and helpers in a run, or stand-ins in a test. On POSIX every child is started detached. */
export interface Host<C extends { close(): Promise<unknown> }> {
  launchHelper(script: string, args: string[]): ChildProcess;
  /** Returns as soon as the process is started, so one that never answers is still ended. */
  launchDaemon(): ChildProcess;
  connect(daemon: ChildProcess): Promise<C>;
  /** Asks the daemon to stop; it may still be running afterwards. */
  requestStop(): Promise<unknown>;
  /** The worker the daemon supervises, which a crash takes down with it. */
  workerPid(): Promise<number | null>;
}

export interface RunResources<C> {
  /** The running daemon's client; throws between a stop and the next start. Read it at each use. */
  readonly client: C;
  helper(script: string, args: string[]): void;
  /** Starts the daemon and connects to it. The one before must have stopped. */
  start(): Promise<void>;
  /** Stops the daemon gracefully and waits until it has exited. */
  stop(): Promise<void>;
  /** Kills the daemon and its worker, without a graceful stop. */
  crash(): Promise<void>;
  /** Runs everything that needs these processes, then ends them all, also when it fails. */
  use<T>(scenario: () => Promise<T>): Promise<T>;
}

export function runResources<C extends { close(): Promise<unknown> }>(host: Host<C>): RunResources<C>;

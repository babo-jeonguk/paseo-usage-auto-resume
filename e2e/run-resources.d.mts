import type { ChildProcess } from "node:child_process";

export interface Host<C extends { close(): Promise<unknown> }> {
  launchHelper(script: string, args: string[]): ChildProcess;
  launchDaemon(): ChildProcess;
  connect(daemon: ChildProcess): Promise<C>;
  requestStop(): Promise<unknown>;
  workerPid(): Promise<number | null>;
  /** Kills what is proven to belong to this run and returns the ids that may still run; called until none is left or `leftoverMs` passed. */
  endOwnedProcesses?(): number[];
  leftoverMs?: number;
}

export interface RunResources<C> {
  readonly client: C;
  helper(script: string, args: string[]): ChildProcess;
  start(): Promise<void>;
  stop(): Promise<void>;
  crash(): Promise<void>;
  use<T>(scenario: () => Promise<T>, options?: { deadlineMs?: number }): Promise<T>;
}

export class Interrupted extends Error {}
export class DeadlinePassed extends Error {}

export function runResources<C extends { close(): Promise<unknown> }>(
  host: Host<C>,
): RunResources<C>;

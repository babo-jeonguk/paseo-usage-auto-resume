import type { ChildProcess } from "node:child_process";

export interface Host<C extends { close(): Promise<unknown> }> {
  launchHelper(script: string, args: string[]): ChildProcess;
  launchDaemon(): ChildProcess;
  connect(daemon: ChildProcess): Promise<C>;
  requestStop(): Promise<unknown>;
  workerPid(): Promise<number | null>;
}

export interface RunResources<C> {
  readonly client: C;
  helper(script: string, args: string[]): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  crash(): Promise<void>;
  use<T>(scenario: () => Promise<T>): Promise<T>;
}

export function runResources<C extends { close(): Promise<unknown> }>(host: Host<C>): RunResources<C>;

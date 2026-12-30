export interface ModelRequest {
  api: string;
  counted: boolean;
  url: string;
  last: string;
  turns?: string[];
}

interface NewContinues {
  count(): number;
  none(): void;
  /** Like `none`, after the time a continue sent by mistake can take to arrive. */
  settledNone(): Promise<void>;
  one(options?: {
    /**
     * Set this after a daemon restart: on a host that gives the plugin no connection of its own, it cannot send until a
     * hook or a request brings one, so `handOver` must be called while waiting.
     */
    afterRestart?: boolean;
  }): Promise<ModelRequest>;
}

export function continueEvidence<Suite extends string>(run: {
  requests(): ModelRequest[];
  apis: Record<Suite, string>;
  defaultMark: string;
  waitFor(
    check: () => Promise<unknown>,
    what: string,
    timeoutMs: number,
    everyMs: number,
  ): Promise<unknown>;
  sleep(ms: number): Promise<unknown>;
  handOver(): Promise<unknown>;
}): (suite: Suite, mark?: string) => NewContinues;

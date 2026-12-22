/** One line of the fake models' request log; see fake-models.mjs. */
export interface ModelRequest {
  api: string;
  /** False for requests that are not model calls. */
  counted: boolean;
  url: string;
  /** The text the request ends with. */
  last: string;
  /** Antigravity only: the latest user turns the request repeats. */
  turns?: string[];
}

/**
 * The continues a suite's models received since this was made. Make it just before the act that may
 * send one. The model log does not name the agent, so it covers every agent of the suite.
 */
export interface NewContinues {
  count(): number;
  /** Fails if any was sent. */
  none(): void;
  /** Waits for one, gives a second one time to follow, and returns the only one; fails on more. */
  one(options?: {
    /** The daemon was restarted: until a client asks the plugin for something, it has no Paseo API to send with. */
    afterRestart?: boolean;
  }): Promise<ModelRequest>;
}

export function continueEvidence<Suite extends string>(run: {
  /** Reads the whole log now. */
  requests(): ModelRequest[];
  /** The name each suite's API has in the log. */
  apis: Record<Suite, string>;
  /** Text only the built-in continue prompt has. */
  defaultMark: string;
  /** Polls until the check returns something truthy; rejects when the time is up. */
  waitFor(check: () => Promise<unknown>, what: string, timeoutMs: number, everyMs: number): Promise<unknown>;
  sleep(ms: number): Promise<unknown>;
  /** Asks the plugin for something, which hands it the Paseo API. */
  handOver(): Promise<unknown>;
}): (suite: Suite, mark?: string) => NewContinues;

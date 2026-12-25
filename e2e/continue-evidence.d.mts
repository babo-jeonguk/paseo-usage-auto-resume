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
  one(options?: {
    /** The daemon was restarted: until a client asks the plugin for something, it has no Paseo API to send with. */
    afterRestart?: boolean;
  }): Promise<ModelRequest>;
}

export function continueEvidence<Suite extends string>(run: {
  requests(): ModelRequest[];
  apis: Record<Suite, string>;
  defaultMark: string;
  waitFor(check: () => Promise<unknown>, what: string, timeoutMs: number, everyMs: number): Promise<unknown>;
  sleep(ms: number): Promise<unknown>;
  handOver(): Promise<unknown>;
}): (suite: Suite, mark?: string) => NewContinues;

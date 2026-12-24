import type { AgentRead, Paseo } from "./paseo";
import type { PaseoAgent } from "./paseo-types";

/** What a script gives for one call; for an agent read also the agent itself, or null for one that is gone. */
type Answer<K extends keyof Paseo> = Awaited<ReturnType<Paseo[K]>> | (K extends "agent" ? PaseoAgent | null : never);
type Step<K extends keyof Paseo> = Answer<K> | ((...args: Parameters<Paseo[K]>) => Answer<K> | Promise<Answer<K>>);
/** The answers to one operation, one per call in turn; the last one repeats. A function makes its answer as it is called, or rejects. */
export type PaseoScript = { [K in keyof Paseo]?: Array<Step<K>> };

/** An agent read that met an ordinary failure. */
export const unreadable = (cause: unknown = new Error("agent file is busy")): AgentRead => ({ kind: "unreadable", agent: null, cause });

const asRead = (answer: Answer<"agent">): AgentRead =>
  answer === null ? { kind: "missing", agent: null } : "kind" in answer ? answer : { kind: "found", agent: answer, project: null };

/**
 * Paseo for the tests of what uses it: the answers a test scripts, and `note` for each call as it
 * starts, which a test can write into one trace with its stores and settings. A call without a
 * script fails. A script says what `Paseo` promises, so what becomes of the plugin API's own errors
 * is tested on the adapter alone.
 */
export function scriptedPaseo(script: PaseoScript, note: (call: string, agentId?: string) => void = () => {}): Paseo {
  const operation = <K extends keyof Paseo>(name: K, word: string) => {
    const answers = [...(script[name] ?? [])] as Array<Step<K>>;
    return async (...args: Parameters<Paseo[K]>): Promise<Answer<K>> => {
      const [subject] = args as Array<string | { id?: string } | undefined>;
      note(word, typeof subject === "object" ? subject.id : subject);
      if (!answers.length) throw new Error(`the test scripts no answer for ${name}`);
      const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
      return typeof answer === "function" ? answer(...args) : (answer as Answer<K>);
    };
  };
  const agent = operation("agent", "agent");
  return {
    agent: async (agentId) => asRead(await agent(agentId)),
    tail: operation("tail", "tail"),
    isBackground: operation("isBackground", "background"),
    configuration: operation("configuration", "cli"),
    scanCandidates: operation("scanCandidates", "scan"),
    providers: operation("providers", "providers"),
    labels: operation("labels", "labels"),
    sendContinue: operation("sendContinue", "send"),
  };
}

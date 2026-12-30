import type { AgentRead, Paseo } from "./paseo";
import type { RawPaseo } from "./paseo-adapter";
import type { PaseoAgent } from "./paseo-types";

type Answer<K extends keyof Paseo> =
  Awaited<ReturnType<Paseo[K]>> | (K extends "agent" ? PaseoAgent | null : never);
type Step<K extends keyof Paseo> =
  Answer<K> | ((...args: Parameters<Paseo[K]>) => Answer<K> | Promise<Answer<K>>);
export type PaseoScript = { [K in keyof Paseo]?: Array<Step<K>> };

export const unreadable = (cause: unknown = new Error("agent file is busy")): AgentRead => ({
  kind: "unreadable",
  agent: null,
  cause,
});

const asRead = (answer: Answer<"agent">): AgentRead =>
  answer === null
    ? { kind: "missing", agent: null }
    : "kind" in answer
      ? answer
      : { kind: "found", agent: answer, project: null };

export function scriptedPaseo(
  script: PaseoScript,
  note: (call: string, agentId?: string) => void = () => {},
): Paseo {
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

export type RawAnswers = Partial<
  Record<
    "list" | "agent" | "tail" | "send" | "workspace" | "config" | "providers" | "access",
    (...args: unknown[]) => unknown
  >
>;

export function rawPaseo(
  answers: RawAnswers,
  note: (request: string, args: unknown[]) => void = () => {},
): RawPaseo {
  const ask =
    (kind: keyof RawAnswers, id: string | null) =>
    async (...args: unknown[]): Promise<unknown> => {
      note(id === null ? kind : `${kind} ${id}`, args);
      return answers[kind]?.(...(id === null ? [] : [id]), ...args);
    };
  return {
    agents: {
      list: ask("list", null),
      ref: (id: string) => ({
        refresh: ask("agent", id),
        send: ask("send", id),
        timeline: { refetch: ask("tail", id) },
      }),
    },
    workspaces: { ref: (id: string) => ({ refresh: ask("workspace", id) }) },
    config: { get: ask("config", null) },
    providers: { snapshot: ask("providers", null) },
    access: { status: ask("access", null) },
  } as unknown as RawPaseo;
}

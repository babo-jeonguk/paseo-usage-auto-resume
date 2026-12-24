import type { AgentRead, Paseo } from "./paseo";
import type { RawPaseo } from "./paseo-adapter";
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

/** What Paseo's plugin API answers to each request, asked for with the ID and the arguments it got; none answers undefined. */
export type RawAnswers = Partial<Record<"list" | "agent" | "tail" | "send" | "workspace" | "config" | "providers", (...args: unknown[]) => unknown>>;

/** Answers and notes every request to the fake API, as it starts. */
class Requests {
  constructor(readonly answers: RawAnswers, readonly note: (request: string, args: unknown[]) => void) {}
  async ask(kind: keyof RawAnswers, id: string | null, ...args: unknown[]): Promise<unknown> {
    this.note(id === null ? kind : `${kind} ${id}`, args);
    return this.answers[kind]?.(...(id === null ? [] : [id]), ...args);
  }
}
class Timeline {
  #requests; #id;
  constructor(requests: Requests, id: string) { this.#requests = requests; this.#id = id; }
  refetch(query: unknown) { return this.#requests.ask("tail", this.#id, query); }
}
class AgentHandle {
  #requests; #id;
  constructor(requests: Requests, id: string) { this.#requests = requests; this.#id = id; }
  get timeline() { return new Timeline(this.#requests, this.#id); }
  refresh() { return this.#requests.ask("agent", this.#id); }
  send(...args: unknown[]) { return this.#requests.ask("send", this.#id, ...args); }
}
class Agents {
  #requests;
  constructor(requests: Requests) { this.#requests = requests; }
  list(query: unknown) { return this.#requests.ask("list", null, query); }
  ref(id: string) { return new AgentHandle(this.#requests, id); }
}
class WorkspaceHandle {
  #requests; #id;
  constructor(requests: Requests, id: string) { this.#requests = requests; this.#id = id; }
  refresh() { return this.#requests.ask("workspace", this.#id); }
}
class Workspaces {
  #requests;
  constructor(requests: Requests) { this.#requests = requests; }
  ref(id: string) { return new WorkspaceHandle(this.#requests, id); }
}
class Config {
  #requests;
  constructor(requests: Requests) { this.#requests = requests; }
  get() { return this.#requests.ask("config", null); }
}
class Providers {
  #requests;
  constructor(requests: Requests) { this.#requests = requests; }
  snapshot() { return this.#requests.ask("providers", null); }
}

/**
 * Paseo's plugin API for the tests of the adapter and of whole flows, with `note` for each request.
 * Its methods reach the answers only through a private field of the object they are on, so any of
 * them, one that hands out another object included, throws when it is called off that object.
 */
export function rawPaseo(answers: RawAnswers, note: (request: string, args: unknown[]) => void = () => {}): RawPaseo {
  const requests = new Requests(answers, note);
  return { agents: new Agents(requests), workspaces: new Workspaces(requests), config: new Config(requests), providers: new Providers(requests) } as unknown as RawPaseo;
}

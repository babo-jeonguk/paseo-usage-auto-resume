import type { Account } from "./paseo/access";

export function createChangeFeed() {
  const listeners = new Set<(agentId: string) => void>();
  return {
    notify(agentId: string): void {
      for (const listener of listeners) {
        try {
          listener(agentId);
        } catch (error) {
          console.error("[usage-auto-resume] change listener failed", String(error));
        }
      }
    },
    subscribe(listener: (agentId: string) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ChangeFeed = ReturnType<typeof createChangeFeed>;

export function createChangeSubscriptions(_feed: ChangeFeed) {
  return {
    async listen(_subscriber: { push(revision: number): Promise<void>; signal: AbortSignal; account?: Account }): Promise<void> {
      throw new Error("not implemented");
    },
    clear(): void {},
  };
}

export type ChangeSubscriptions = ReturnType<typeof createChangeSubscriptions>;

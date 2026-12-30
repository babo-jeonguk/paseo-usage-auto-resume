import { AccountDenied, type Account } from "./paseo/access";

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

export function createChangeSubscriptions(feed: ChangeFeed) {
  const active = new Set<() => void>();
  return {
    listen(subscriber: { push(revision: number): Promise<void>; signal: AbortSignal; account?: Account }): Promise<void> {
      if (subscriber.signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        let open = true;
        let revision = 0;
        let unsubscribe = () => {};
        const finish = (failure?: { error: unknown }) => {
          if (!open) return;
          open = false;
          unsubscribe();
          subscriber.signal.removeEventListener("abort", stop);
          active.delete(stop);
          if (failure) reject(failure.error);
          else resolve();
        };
        const stop = () => finish();
        const push = (value: number) => {
          void subscriber.push(value).catch((error) => {
            console.error("[usage-auto-resume] could not push a change", String(error));
          });
        };
        const changed = async (agentId: string) => {
          // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require `account` and remove this check.
          if (subscriber.account) {
            try {
              await subscriber.account.confirm(agentId, "read");
            } catch (error) {
              if (error instanceof AccountDenied) return;
              finish({ error });
              return;
            }
          }
          if (!open) return;
          push(revision++);
        };
        unsubscribe = feed.subscribe((agentId) => void changed(agentId));
        active.add(stop);
        subscriber.signal.addEventListener("abort", stop, { once: true });
        push(revision++);
      });
    },
    clear(): void {
      for (const stop of [...active]) stop();
    },
  };
}

export type ChangeSubscriptions = ReturnType<typeof createChangeSubscriptions>;

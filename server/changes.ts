/** Notified by every successful write to the job or history store; the client then refetches through the existing RPCs. */
export function createChangeFeed() {
  let revision = 0;
  const listeners = new Set<(revision: number) => void>();
  return {
    revision: () => revision,
    notify(): void {
      revision += 1;
      for (const listener of listeners) {
        try {
          listener(revision);
        } catch (error) {
          console.error("[usage-auto-resume] change listener failed", String(error));
        }
      }
    },
    subscribe(listener: (revision: number) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ChangeFeed = ReturnType<typeof createChangeFeed>;

export function createChangeSubscriptions(feed: ChangeFeed) {
  const listeners = new Set<() => void>();
  return {
    listen(push: (revision: number) => void, signal: AbortSignal): void {
      const unsubscribe = feed.subscribe(push);
      listeners.add(unsubscribe);
      signal.addEventListener("abort", () => {
        unsubscribe();
        listeners.delete(unsubscribe);
      }, { once: true });
      push(feed.revision());
    },
    clear(): void {
      for (const unsubscribe of listeners) unsubscribe();
      listeners.clear();
    },
  };
}

export type ChangeSubscriptions = ReturnType<typeof createChangeSubscriptions>;

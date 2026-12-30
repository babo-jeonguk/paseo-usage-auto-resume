// The one place a promise hands its resolver out, so a held step and a wait
// for a change each have one implementation: what settles the promise is given
// to whoever holds it.
export function settleable<T>() {
  const settle: { resolve: (value: T) => void; reject: (error: unknown) => void } = {
    resolve: () => {},
    reject: () => {},
  };
  const promise = new Promise<T>((resolve, reject) => {
    settle.resolve = resolve;
    settle.reject = reject;
  });
  return { promise, ...settle };
}

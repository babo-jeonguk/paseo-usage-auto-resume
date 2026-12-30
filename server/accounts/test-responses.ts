export function stalledBody() {
  let started = () => {};
  let ended = false;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const answer = (options: RequestInit | undefined): Response => {
    const response = new Response(null, { status: 200 });
    response.json = () =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          ended = true;
          reject(new Error("aborted"));
        });
        started();
      });
    return response;
  };
  return { answer, reading, aborted: () => ended };
}

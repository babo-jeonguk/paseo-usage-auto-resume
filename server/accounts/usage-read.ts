export const READ_TIMEOUT_MS = 15_000;

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * `read` must be awaited inside the `try`: the timer then also ends an answer whose body stalls, which would otherwise
 * hold up the check without end.
 */
export async function timedRead<T>(
  fetchApi: typeof fetch,
  url: string,
  headers: Record<string, string>,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetchApi(url, { headers, signal: controller.signal, redirect: "error" });
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

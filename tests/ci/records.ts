// JSON.parse yields null for `null`, so arrays and null are not records.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

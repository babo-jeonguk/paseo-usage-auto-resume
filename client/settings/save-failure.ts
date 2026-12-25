export type SaveTarget = { kind: "switch"; label: string; on: boolean } | { kind: "named"; name: string } | { kind: "unknown" };

/** A failed save as the user sees it. The raw error stays out of it; log that instead. */
export interface SaveFailure {
  message: string;
  reload: boolean;
}

// Paseo reports a revision conflict and a schema-version mismatch only as text; both ask for a reload.
const CONFLICT = /changed on another client|before saving a different schema version/i;

export function saveFailure(error: string | null, target: SaveTarget): SaveFailure {
  if (error && CONFLICT.test(error)) {
    return { message: "Settings changed elsewhere. Reload and try again.", reload: true };
  }
  const message =
    target.kind === "switch"
      ? `Couldn’t turn ${target.on ? "on" : "off"} ${target.label}. Try again.`
      : target.kind === "named"
        ? `Couldn’t save the ${target.name}. Try again.`
        : "Couldn’t save the setting. Try again.";
  return { message, reload: false };
}

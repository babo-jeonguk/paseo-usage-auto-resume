export type SaveTarget =
  | { kind: "switch"; label: string; on: boolean }
  | { kind: "choice"; label: string; choice: string }
  | { kind: "named"; name: string }
  | { kind: "unknown" };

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
  return { message: unsaved(target), reload: false };
}

function unsaved(target: SaveTarget): string {
  switch (target.kind) {
    case "switch":
      return `Couldn’t turn ${target.on ? "on" : "off"} ${target.label}. Try again.`;
    case "choice":
      return `Couldn’t set ${target.label} to ${target.choice}. Try again.`;
    case "named":
      return `Couldn’t save the ${target.name}. Try again.`;
    case "unknown":
      return "Couldn’t save the setting. Try again.";
  }
}

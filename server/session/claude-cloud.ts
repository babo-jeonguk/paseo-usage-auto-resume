const historical = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
export const addedCloudSwitches = [
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
] as const;
export const cloudSwitches = [...historical, ...addedCloudSwitches] as const;

export const switchedOn = (value: unknown) =>
  !["", "false", "0"].includes(String(value ?? "").toLowerCase());

export function usesClaudeCloud(env: Record<string, unknown>, instance: boolean): boolean {
  return (instance ? cloudSwitches : historical).some((name) => switchedOn(env[name]));
}

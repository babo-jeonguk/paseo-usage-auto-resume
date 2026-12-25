import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export type Colors = PluginSurfaceProps["theme"]["colors"];

// The sidebar keeps its own sheet.
export const bodyText = (colors: Colors) => ({ color: colors.foreground, fontSize: 14 });
export const headingText = (colors: Colors) => ({ color: colors.foreground, fontSize: 16, fontWeight: "600" as const });
export const mutedText = (colors: Colors) => ({ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 });
export const dangerText = (colors: Colors) => ({ ...mutedText(colors), color: colors.statusDanger });
export const inputText = (colors: Colors) => ({ ...bodyText(colors), lineHeight: 20 });
export const clockText = (colors: Colors) => ({ ...bodyText(colors), fontSize: 28, fontWeight: "600" as const, fontVariant: ["tabular-nums" as const] });
export const chipText = (colors: Colors) => ({ ...bodyText(colors), fontSize: 13, fontVariant: ["tabular-nums" as const] });
export const accentText = (colors: Colors) => ({ color: colors.accentForeground, fontSize: 14, fontWeight: "600" as const });

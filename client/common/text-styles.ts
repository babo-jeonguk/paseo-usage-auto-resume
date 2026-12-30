import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export type Theme = PluginSurfaceProps["theme"];
export type Colors = Theme["colors"];

interface FontSizes {
  readonly sm: number;
  readonly base: number;
  readonly content: number;
  readonly lg: number;
  readonly xl: number;
  readonly "2xl": number;
  readonly "3xl": number;
}
/** COMPAT(themeFontSize): added in v0.21.0, remove once floor >= v0.21.0. Older SDK types do not list `fontSize`. */
type SizedTheme = Theme & { readonly fontSize?: FontSizes };

/**
 * COMPAT(themeFontSize): added in v0.21.0, remove once floor >= v0.21.0. Delete these tables and replace
 * `fontSizes(...)` with `theme.fontSize` and `unsizedText` with `bodyText`.
 */
const LEGACY_SIZES: FontSizes = {
  sm: 13,
  base: 14,
  content: 14,
  lg: 16,
  xl: 18,
  "2xl": 22,
  "3xl": 28,
};
const LEGACY = {
  shared: LEGACY_SIZES,
  list: { ...LEGACY_SIZES, sm: 12, "3xl": 26 },
  timeEditor: { ...LEGACY_SIZES, sm: 12, xl: 19 },
};

export const fontSizes = (theme: SizedTheme, surface: keyof typeof LEGACY = "shared"): FontSizes =>
  theme.fontSize ?? LEGACY[surface];

/** For text that takes the host's default size where the theme has none. */
export const unsizedText = (theme: SizedTheme) =>
  theme.fontSize ? bodyText(theme) : { color: theme.colors.foreground };

export const bodyLineHeight = (fontSize: number) => (fontSize * 10) / 7;

export const bodyText = (theme: Theme) => ({
  color: theme.colors.foreground,
  fontSize: fontSizes(theme).base,
});
export const headingText = (theme: Theme) => ({
  color: theme.colors.foreground,
  fontSize: fontSizes(theme).lg,
  fontWeight: "600" as const,
});
export const smallText = (theme: Theme) => ({
  color: theme.colors.foreground,
  fontSize: fontSizes(theme).sm,
});
export const mutedText = (theme: Theme) => {
  const { sm } = fontSizes(theme);
  return { color: theme.colors.foregroundMuted, fontSize: sm, lineHeight: (sm * 19) / 13 };
};
export const dangerText = (theme: Theme) => ({
  ...mutedText(theme),
  color: theme.colors.statusDanger,
});
export const inputText = (theme: Theme, token: "content" | "base") => {
  const fontSize = fontSizes(theme)[token];
  return { color: theme.colors.foreground, fontSize, lineHeight: bodyLineHeight(fontSize) };
};
export const clockText = (theme: Theme) => ({
  color: theme.colors.foreground,
  fontSize: fontSizes(theme)["3xl"],
  fontWeight: "600" as const,
  fontVariant: ["tabular-nums" as const],
});
export const chipText = (theme: Theme) => ({
  ...smallText(theme),
  fontVariant: ["tabular-nums" as const],
});
export const accentText = (theme: Theme) => ({
  color: theme.colors.accentForeground,
  fontSize: fontSizes(theme).base,
  fontWeight: "600" as const,
});

// Judges comments: work history, separator lines, length. Ported from babo-jeonguk/BaboJUBot, as are the rules that use it.
import type { Rule } from "eslint";

/** One comment: its text lines, its marks (`close` is empty for a line comment), and the text `before` it on its line. `at` comes back as the place of a problem. */
export type CommentLines<T> = {
  at: T;
  line: number;
  endLine: number;
  before: string;
  open: string;
  close: string;
  lines: string[];
};
type History<T> = { kind: "history"; at: T };
type Separator<T> = { kind: "separator"; at: T };
type TooLong<T> = { kind: "tooLong"; at: T; count: number };

// Another repository's issue (`owner/repo#1`), a URL fragment and a color with letters are not history; a color of digits only counts as history.
const historyMarker = /(?<![\w/])#\d+(?!\w)|\bPR ?#?\d|\d+ ?회차|\bround \d+/iu;
const regexText = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The `owner/repo#1` form and the issue and PR URLs of `repository` itself count as history too. */
export function workHistoryIn(repository: string): (text: string) => boolean {
  const name = regexText(repository);
  const own = new RegExp(
    `(?<![\\w.-])${name}#\\d+(?!\\w)|github\\.com/${name}/(?:issues|pull)/\\d+`,
    "iu"
  );
  return (text: string) => historyMarker.test(text) || own.test(text);
}

export function githubRepository(repository: unknown): string {
  const url =
    typeof repository === "object" && repository !== null && "url" in repository
      ? repository.url
      : undefined;
  const name =
    typeof url === "string"
      ? /^(?:git\+)?https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/u.exec(url)?.[1]
      : undefined;
  if (name === undefined)
    throw new Error(
      "package.json repository must be { url: https://github.com/<owner>/<repo>.git }"
    );
  return name;
}

export const repositoryOption = {
  type: "object",
  properties: {
    repository: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+$" },
  },
  required: ["repository"],
  additionalProperties: false,
} satisfies Rule.RuleMetaData["schema"];

const markedLine = (
  { open, close, lines }: CommentLines<unknown>,
  line: string,
  index: number
) =>
  `${index === 0 ? open : ""}${line}${index === lines.length - 1 ? close : ""}`;

// An `owner/repo` right before the mark.
const repositoryBefore = /(?<![\w.-])[\w.-]+\/[\w.-]+$/u;

function oncePerPlace<T, P extends { at: T }>(problems: P[]): P[] {
  const seen = new Set<T>();
  return problems.filter(({ at }) => {
    if (seen.has(at)) return false;
    seen.add(at);
    return true;
  });
}

/** Reads the text with and without its marks; not with them after another repository's `owner/repo`, whose issue a glued number would be. */
export function historyComments<T>(
  comments: CommentLines<T>[],
  repository: string
): History<T>[] {
  const isHistory = workHistoryIn(repository);
  const otherRepository = (before: string) => {
    const name = repositoryBefore.exec(before)?.[0];
    return (
      name !== undefined && name.toLowerCase() !== repository.toLowerCase()
    );
  };
  const readings = (comment: CommentLines<T>) =>
    otherRepository(comment.before)
      ? [comment.lines]
      : [
          comment.lines,
          comment.lines.map((line, index) => markedLine(comment, line, index)),
        ];
  return oncePerPlace(
    comments
      .filter((comment) =>
        readings(comment).some((lines) => isHistory(lines.join("\n")))
      )
      .map((comment): History<T> => ({ kind: "history", at: comment.at }))
  );
}

// A run is three or more punctuation or symbol characters, side by side or each one space apart (`* * *`).
const run =
  /[\p{P}\p{S}]{3,}|(?<![\p{P}\p{S}])[\p{P}\p{S}](?![\p{P}\p{S}])(?: [\p{P}\p{S}](?![\p{P}\p{S}])){2,}/gu;
/** A line with at least this share of its characters in runs is a separator. */
export const separatorShare = 0.65;
// The same symbol repeated at the start or end of a line. Dots count from four on: three are an ellipsis.
const headRun = /([\p{P}\p{S}])\1*/uy;
const tailRun = /([\p{P}\p{S}])\1*$/u;
const longEnough = (found: string) =>
  [...found].length >= (/^[.…]/u.test(found) ? 4 : 3);

/** Whether a run reaches into the text: one made of the comment's marks alone does not count. */
const inText = (start: number, end: number, open: number, textEnd: number) =>
  Math.max(start, open) < Math.min(end, textEnd);

const glyphs = (text: string) => [...text.replace(/\s/gu, "")].length;

function edgeRun(line: string, open: number, textEnd: number): boolean {
  const reaches = (start: number, found: string) =>
    inText(start, start + found.length, open, textEnd) && longEnough(found);
  const textHead = line.slice(open).search(/\S/u);
  const heads = [line.search(/\S/u), textHead === -1 ? -1 : open + textHead];
  const tails = [line.trimEnd(), line.slice(0, textEnd).trimEnd()];
  return (
    heads.some((at) => {
      if (at === -1) return false;
      headRun.lastIndex = at;
      const found = headRun.exec(line);
      return found !== null && reaches(at, found[0]);
    }) ||
    tails.some((before) => {
      const found = tailRun.exec(before);
      return found !== null && reaches(found.index, found[0]);
    })
  );
}

/** The share of run characters among the text and the marks glued to a run, spaces left out. */
function runShare(line: string, open: number, textEnd: number): number {
  let inRuns = 0;
  let marks = 0;
  for (const found of line.matchAll(run)) {
    const end = found.index + found[0].length;
    if (!inText(found.index, end, open, textEnd)) continue;
    inRuns += glyphs(found[0]);
    marks +=
      glyphs(line.slice(found.index, open)) + glyphs(line.slice(textEnd, end));
  }
  const total = glyphs(line.slice(open, textEnd)) + marks;
  return total === 0 ? 0 : inRuns / total;
}

function separatorLine(open: string, text: string, close: string): boolean {
  const line = `${open}${text}${close}`;
  const textEnd = line.length - close.length;
  return (
    edgeRun(line, open.length, textEnd) ||
    runShare(line, open.length, textEnd) >= separatorShare
  );
}

export function separatorComments<T>(
  comments: CommentLines<T>[]
): Separator<T>[] {
  return oncePerPlace(
    comments
      .filter(({ open, close, lines }) =>
        lines.some((line, index) =>
          separatorLine(
            index === 0 ? open : "",
            line,
            index === lines.length - 1 ? close : ""
          )
        )
      )
      .map((comment): Separator<T> => ({ kind: "separator", at: comment.at }))
  );
}

export const maxCommentLines = 3;
// No formatter wraps comments, so a long line counts once per this width.
export const commentLineWidth = 120;

/** Comments on the same or the next line count as one run, placed at its first comment. Blank lines count as none. */
export function longCommentRuns<T>(comments: CommentLines<T>[]): TooLong<T>[] {
  const runs: { at: T; count: number; end: number }[] = [];
  for (const comment of comments) {
    const count = comment.lines.reduce(
      (sum, line) => sum + Math.ceil(line.trim().length / commentLineWidth),
      0
    );
    const last = runs.at(-1);
    if (last && comment.line <= last.end + 1) {
      last.count += count;
      last.end = comment.endLine;
    } else runs.push({ at: comment.at, count, end: comment.endLine });
  }
  return runs
    .filter((run) => run.count > maxCommentLines)
    .map((run) => ({ kind: "tooLong", at: run.at, count: run.count }));
}

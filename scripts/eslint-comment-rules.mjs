import { originOf } from "./eslint-imports.mjs";
import {
  commentLineWidth,
  historyComments,
  longCommentRuns,
  maxCommentLines,
  repositoryOption,
  separatorComments,
  workHistoryIn,
} from "./comment-judgment.mts";

const commentGuide = "(CODING_STANDARDS.md#comments)";

// Comments that lint, TypeScript, test runners and bundlers read. The rules leave them alone.
const directiveComment =
  /^\s*(eslint|globals? |exported |@ts-|[vc]8 ignore|istanbul |prettier-ignore|@vitest-environment|\/ *<|[@#]__PURE__)/;

function proseComments(sourceCode) {
  return sourceCode
    .getAllComments()
    .filter(
      (comment) =>
        comment.type !== "Shebang" && !directiveComment.test(comment.value)
    );
}

/** What the judgment reads: a block comment without the `*` or `!` of its opening mark and the `*` before its lines. */
const judgedComments = (sourceCode) =>
  proseComments(sourceCode).map((comment) => ({
    at: comment,
    line: comment.loc.start.line,
    endLine: comment.loc.end.line,
    before: sourceCode.text.slice(
      comment.range[0] - comment.loc.start.column,
      comment.range[0]
    ),
    open: comment.type === "Line" ? "//" : "/*",
    close: comment.type === "Line" ? "" : "*/",
    lines: comment.value
      .split("\n")
      .map((line, index) =>
        comment.type === "Block"
          ? line.replace(index === 0 ? /^[*!]/u : /^\s*\*/u, "")
          : line
      ),
  }));

const noHistoryComment = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description:
        "keep work history such as issue and PR numbers out of comments",
    },
    schema: [repositoryOption],
    messages: {
      history: `This comment records work history (an issue or PR number, a review round). Git and the PR keep it: remove it and keep only the reason the code cannot show. Write another repository's issue as \`owner/repo#number\` ${commentGuide}.`,
    },
  },
  create(context) {
    const [{ repository }] = context.options;
    return {
      Program() {
        for (const { at } of historyComments(
          judgedComments(context.sourceCode),
          repository
        ))
          context.report({ loc: at.loc, messageId: "history" });
      },
    };
  },
};

const noSeparatorComment = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: { description: "do not divide code with comments of symbols" },
    schema: [],
    messages: {
      separator: `This comment is a separator line of repeated symbols. Remove it and divide code by files, functions and names ${commentGuide}.`,
    },
  },
  create(context) {
    return {
      Program() {
        for (const { at } of separatorComments(
          judgedComments(context.sourceCode)
        ))
          context.report({ loc: at.loc, messageId: "separator" });
      },
    };
  },
};

const maxCommentLinesRule = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description: `keep a run of comments within ${maxCommentLines} lines`,
    },
    schema: [],
    messages: {
      tooLong: `This run of comments takes {{count}} lines (at most ${maxCommentLines}; a long line counts once per ${commentLineWidth} characters). Put what a type or function promises into types and names, tests or docs/behavior.md, and keep only the reason the code cannot show, within ${maxCommentLines} lines ${commentGuide}.`,
    },
  },
  create(context) {
    return {
      Program() {
        for (const { at, count } of longCommentRuns(
          judgedComments(context.sourceCode)
        ))
          context.report({
            loc: at.loc,
            messageId: "tooLong",
            data: { count: String(count) },
          });
      },
    };
  },
};

const repoModule = /^\.{1,2}\//;
// Vitest's `it` is its `test`, and the node:test module is itself the test function (sameValues in eslint-imports.mjs).
const testFunctions = new Set([
  "module:@playwright/test:test",
  "module:vitest:test",
  "module:node:test:",
]);

/** With `global`, undeclared globals count too: Vitest's, and a `…Test` another file set up. */
function isTestOrigin(origin, global) {
  if (!origin) return false;
  let { path } = origin;
  while (path.at(-1) === "extend()") path = path.slice(0, -1);
  if (origin.global !== undefined)
    return global && path.length === 0 && testNames.test(origin.global);
  // A helper of this repository is a value named `…Test`, or what a function of such a name returned.
  return (
    testFunctions.has(`module:${origin.module}:${path.join(".")}`) ||
    (repoModule.test(origin.module) &&
      path.length === 1 &&
      testNames.test(path[0].replace(/\(\)$/, "")))
  );
}

const hookModules = new Set(["vitest", "node:test"]);

const testNames = /^(it|test)$|Test$/;

const caseModifiers = new Set([
  "only",
  "skip",
  "fixme",
  "fail",
  "fails",
  "concurrent",
  "sequential",
  "todo",
]);

const bodyModifiers = new Set([
  ...caseModifiers,
  "each()",
  "for()",
  "skipIf()",
  "runIf()",
]);

const groupNames = new Set(["describe", "suite"]);

function isTestOrGroup(origin) {
  if (isTestOrigin(origin, true)) return true;
  if (!origin) return false;
  if (origin.global !== undefined)
    return origin.path.length === 0 && groupNames.has(origin.global);
  if (!groupNames.has(origin.path.at(-1))) return false;
  const base = { ...origin, path: origin.path.slice(0, -1) };
  return (
    (base.path.length === 0 && hookModules.has(base.module)) ||
    isTestOrigin(base, true)
  );
}

// A group's way of running (`describe.serial`) takes a title too.
const titleModifiers = new Set([...bodyModifiers, "serial", "parallel"]);

// An interpolation reads as a space: a number it makes (`#${n}`) is not seen, and a number after an interpolated repository counts as history.
// Joined strings, a title in a variable and the reason of a `test.skip` are not read.
function titleText(node) {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node?.type === "TemplateLiteral")
    return node.quasis.map((quasi) => quasi.value.raw).join(" ");
  return undefined;
}

const noHistoryTitle = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description:
        "keep work history such as issue and PR numbers out of test, group and step titles",
    },
    schema: [repositoryOption],
    messages: {
      history:
        "This test, group or step title records work history (an issue or PR number, a review round). Let it state the behavior the test guards; git and the PR keep the history. Write another repository's issue as `owner/repo#number` (CODING_STANDARDS.md#comments).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const [{ repository }] = context.options;
    const isHistory = workHistoryIn(repository);
    return {
      CallExpression(node) {
        const title = titleText(node.arguments[0]);
        if (title === undefined || !isHistory(title)) return;
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        if (!origin) return;
        let { path } = origin;
        while (titleModifiers.has(path.at(-1))) path = path.slice(0, -1);
        const step =
          path.at(-1) === "step" &&
          isTestOrigin({ ...origin, path: path.slice(0, -1) }, true);
        if (step || isTestOrGroup({ ...origin, path }))
          context.report({ node: node.arguments[0], messageId: "history" });
      },
    };
  },
};

export default {
  rules: {
    "no-history-comment": noHistoryComment,
    "no-separator-comment": noSeparatorComment,
    "max-comment-lines": maxCommentLinesRule,
    "no-history-title": noHistoryTitle,
  },
};

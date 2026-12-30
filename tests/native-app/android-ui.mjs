export const PACKAGE = "sh.paseo";
export const PILL_TITLE = "Auto Resume";
// The app's Auto Resume row and heading have the pill's name too. Only the pill shows a time or a state.
export const PILL_LABEL =
  /^(?:Resume|Tmr|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Check|Retry|Resuming|Unavailable)\b/;

// adb exits with a code while the device is not answering yet, and `execFile` kills it at its time limit. A command that
// could not start has a string code and must not be tried again.
export const adbRefused = (error) => typeof error.code === "number" || error.killed === true;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decoded = (value) =>
  value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) =>
    name[0] === "#"
      ? String.fromCodePoint(
          Number(name[1].toLowerCase() === "x" ? `0${name.slice(1)}` : name.slice(1)),
        )
      : (ENTITIES[name] ?? whole),
  );

function nodeOf(tag) {
  const a = Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decoded(value)]),
  );
  const [x1, y1, x2, y2] = (a.bounds?.match(/-?\d+/g) ?? []).map(Number);
  return {
    resourceId: a["resource-id"] ?? "",
    desc: a["content-desc"] ?? "",
    text: a.text ?? "",
    cls: a.class ?? "",
    pkg: a.package ?? "",
    x: (x1 + x2) / 2,
    y: (y1 + y2) / 2,
    children: [],
  };
}

export function uiTree(xml) {
  const root = {
    resourceId: "",
    desc: "",
    text: "",
    cls: "",
    pkg: "",
    x: NaN,
    y: NaN,
    children: [],
  };
  const open = [root];
  for (const [tag] of xml.matchAll(/<\/?node\b[^>]*>/g)) {
    if (tag.startsWith("</")) {
      if (open.length > 1) open.pop();
      continue;
    }
    const node = nodeOf(tag);
    open.at(-1).children.push(node);
    if (!tag.endsWith("/>")) open.push(node);
  }
  return root;
}

export function* allNodes(node) {
  for (const child of node.children) {
    yield child;
    yield* allNodes(child);
  }
}

export const findNode = (tree, matches) => [...allNodes(tree)].find(matches) ?? null;
export const nodeById = (tree, id) => findNode(tree, (node) => node.resourceId === id);
export const labelled = (label) => (tree) =>
  findNode(tree, (node) => node.pkg === PACKAGE && [node.text, node.desc].includes(label));

export function pillOf(tree) {
  for (const node of allNodes(tree)) {
    if (node.pkg !== PACKAGE || node.desc !== PILL_TITLE) continue;
    const label = findNode(node, ({ text }) => text !== "")?.text ?? "";
    if (PILL_LABEL.test(label)) return { node, label };
  }
  return null;
}

export class AppCrashed extends Error {
  name = "AppCrashed";

  constructor(title) {
    super(`The app under test crashed: ${title}`);
  }
}

// Android's error dialog names its app only in the title. The system process's dialog can come back after every Wait,
// and Android never ends that process for a Close.
export function systemDialog(tree, app) {
  const close = nodeById(tree, "android:id/aerr_close");
  if (!close) return null;
  const title = nodeById(tree, "android:id/alertTitle")?.text ?? "";
  const about = (name) => title.startsWith(`${name} `);
  const wait = nodeById(tree, "android:id/aerr_wait");
  if (!wait && about(app)) throw new AppCrashed(title);
  return { title, answer: wait && !about("Process system") ? wait : close };
}

export function approvalSheet(tree) {
  const nodes = [...allNodes(tree)].filter((node) =>
    node.resourceId.startsWith("plugin-execution-approval"),
  );
  if (!nodes.length) return null;
  const part = (name) =>
    nodes.find((node) => node.resourceId === `plugin-execution-approval-${name}`) ?? null;
  return {
    allow: part("allow"),
    plugin: part("plugin")?.text ?? "",
    host: part("host")?.text ?? "",
  };
}

// The conversation behind an open drawer stays in the dump.
export const drawerOpen = (tree) => nodeById(tree, "sidebar-global-new-workspace") !== null;

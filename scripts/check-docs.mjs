import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve, relative, sep, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function prose(source) {
  let fence;
  let comment = false;
  return source.split(/\r?\n/).map((line) => {
    const mark = line.match(/^ {0,3}([`~]{3,})/)?.[1];
    if (fence) {
      if (mark?.startsWith(fence)) fence = null;
      return "";
    }
    if (!comment && mark) fence = mark;
    let visible = "";
    for (const part of line.replace(/(`+).*?\1/g, "").split(/(<!--|-->)/)) {
      if (part === "<!--") comment = true;
      else if (part === "-->") comment = false;
      else if (!comment) visible += part;
    }
    return visible;
  });
}

function anchors(source) {
  const ids = new Set();
  for (const line of prose(source.replace(/^([#]+ .*)$/gm, (s) => s.replaceAll("`", "")))) {
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+)/)?.[1];
    if (!heading) continue;
    const slug = heading
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "")
      .replaceAll(" ", "-");
    let id = slug;
    for (let n = 1; ids.has(id); n++) id = slug + "-" + n;
    ids.add(id);
  }
  return ids;
}

export function documents(root) {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.md"],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  )
    .split("\0")
    .filter((file) => file && existsSync(resolve(root, file)));
}

export function checkDocs(root, files, { plugin = root, historical = () => false } = {}) {
  const graph = new Map(files.filter((file) => !historical(file)).map((file) => [file, new Set()]));

  const errors = [];
  const cache = new Map();
  for (const file of files) {
    const path = resolve(root, file);
    const source = readFileSync(path, "utf8");
    if (graph.has(file))
      source.split(/\r?\n/).forEach((line, index) => {
        if (/(?:^|[^\w.~-])(?:\/(?:home|Users)|[A-Za-z]:[\\/]Users)[\\/][\w.-]+/i.test(line))
          errors.push(file + ":" + (index + 1) + " absolute home path");
      });
    prose(source).forEach((line, index) => {
      for (const match of line.matchAll(
        /\]\((<[^>]+>|(?:[^()\s]|\([^()]*\))+)(?:\s+"[^"]*")?\)|^ {0,3}\[[^\]]+\]:\s+(\S+)/g,
      )) {
        const link = (match[1] || match[2]).replace(/^<|>$/g, "");
        const local = link.match(
          /^https:\/\/github\.com\/babo-jeonguk\/paseo-usage-auto-resume\/(?:blob|tree)\/main\/(.+)$/,
        );
        if (!local && /^(?:[a-z]+:|\/\/)/i.test(link)) continue;
        const [name, fragment] = (local?.[1] ?? link).split("#");
        try {
          const target = name
            ? resolve(local ? plugin : dirname(path), decodeURIComponent(name.split("?")[0]))
            : path;
          const key = relative(root, target).split(sep).join("/");
          if (key === ".." || key.startsWith("../") || isAbsolute(key) || !existsSync(target))
            throw Error("missing path");
          if (name && graph.has(key) && !(file === "README.ko.md" && key === "README.md"))
            graph.get(file)?.add(key);
          if (fragment && !/^L\d+(-L\d+)?$/.test(fragment) && extname(target) === ".md") {
            if (!cache.has(target)) cache.set(target, anchors(readFileSync(target, "utf8")));
            if (!cache.get(target).has(decodeURIComponent(fragment)))
              throw Error("missing heading");
          }
        } catch (error) {
          errors.push(file + ":" + (index + 1) + " " + link + " (" + error.message + ")");
        }
      }
    });
  }
  const visiting = new Set(),
    visited = new Set();
  function visit(file) {
    if (!graph.has(file)) return;
    if (visiting.has(file)) {
      errors.push("cycle: " + [...visiting, file].join(" -> "));
      return;
    }
    if (visited.has(file)) return;
    visiting.add(file);
    for (const next of graph.get(file)) visit(next);
    visiting.delete(file);
    visited.add(file);
  }
  visit("AGENTS.md");
  visit("README.md");
  for (const file of graph.keys()) {
    if (!visited.has(file) && /^(docs\/(?!adr\/)|(?:.*\/)?GLOSSARY\.md$)/.test(file))
      errors.push(file + " unreachable from AGENTS.md or README.md");
  }
  for (const file of graph.keys()) visit(file);
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = documents(root);
  const errors = checkDocs(root, files);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Checked " + files.length + " Markdown files.");
}
